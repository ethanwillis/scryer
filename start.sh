#!/usr/bin/env bash
# Local operator entrypoint. No host Docker socket or home directory enters the VM.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
die() { printf 'scryer: %s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'USAGE'
Usage: ./start.sh [start|studio|test|integration|live|stop]
  start        Build/reuse the local Linux VM and serve http://127.0.0.1:8787 (default).
  studio       Build the same VM renderer for the local HTTPS Studio gateway (port 9443).
  test         Run the unit tests on this computer (Node 24 and npm; no VM).
  integration  Start the VM and exercise the real workers, media and browser embeds.
  live         Start the VM and test both public KnowScam source URLs (needs network).
  stop         Shut down the local VM; keep installed dependencies and build caches.

VM commands require Lima (macOS: brew install lima). Initial setup downloads the
Linux image, worker dependencies and browser. Start returns when the service is
ready; use stop when finished. No host Docker daemon or sudo required.
USAGE
}
unit_tests() {
  command -v node >/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || die 'The unit tests need Node 24+. Select it first (e.g. nvm use 24).'
  command -v npm >/dev/null || die 'The unit tests need npm on PATH.'
  local key stamp=node_modules/.scryer-unit-deps
  key=$(node -e 'const h=require("node:crypto").createHash("sha256"); for (const f of ["package.json","package-lock.json"]) h.update(require("node:fs").readFileSync(f)); console.log(h.digest("hex"))')
  if [[ ! -f $stamp || $(cat "$stamp") != "$key" ]]; then
    GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=url.https://github.com/.insteadOf \
      GIT_CONFIG_VALUE_0=ssh://git@github.com/ npm ci --prefer-offline --ignore-scripts --no-audit --no-fund
    printf '%s\n' "$key" >"$stamp"
  fi
  exec npm test
}

# The control plane gets its own SSH key and instance store, never ~/.lima or
# an operator-supplied LIMA_HOME. Don't pass host proxy credentials, an agent,
# LIMA_SHELL, a custom SSH command or other ambient options to Lima.
host_lima() {
  env -i PATH="$PATH" HOME="$HOME" LC_ALL=C LIMA_HOME="$LIMA_HOME" \
    XDG_CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}" limactl --tty=false "$@"
}

host_template() {
  cat <<YAML
minimumLimaVersion: 2.2.0
vmType: $1
images:
- {arch: aarch64, location: "https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-arm64.qcow2"}
- {arch: x86_64, location: "https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2"}
cpus: 4
memory: 4GiB
disk: 48GiB
user: {name: scryer-admin, comment: Scryer VM operator, uid: 1001, shell: /bin/bash}
plain: true
mounts: []
containerd: {system: false, user: false}
ssh: {forwardAgent: false, forwardX11: false, forwardX11Trusted: false, loadDotSSHPubKeys: false, overVsock: false}
propagateProxyEnv: false
# Plain mode ignores ALL dynamic forwards. Only this static application rule
# remains, in addition to Lima's private SSH management channel.
portForwards:
- {static: true, proto: tcp, guestIP: 127.0.0.1, guestPort: 8787, hostIP: 127.0.0.1, hostPort: 8787}
provision:
- mode: data
  path: /etc/scryer-local-vm
  permissions: "0600"
  overwrite: false
  content: |
    scryer-local-v1
- mode: data
  path: /etc/scryer-local-owner
  permissions: "0600"
  overwrite: false
  content: |
    $2
message: $2
YAML
}

# The Debian cloud image already includes Python for cloud-init. Consume bytes
# only, never tar ownership, permissions, links, device nodes or pathnames not
# in the host manifest. Do not run code from the archive until it is complete.
host_install_source() {
  local installer
  installer=$(cat <<'PY'
import ctypes, os, shutil, sys, tarfile, tempfile
from pathlib import Path

owner = sys.argv[1] + '\n'
if Path('/etc/scryer-local-owner').read_text() != owner:
    sys.exit('Scryer: guest ownership marker mismatch; refusing install')
root = Path('/opt/scryer')
stamp = '.scryer-local-tree'
if root.is_symlink() or (root.exists() and (
        not root.is_dir() or root.stat().st_uid != 0 or root.stat().st_mode & 0o022 or
        (root / stamp).is_symlink() or not (root / stamp).is_file() or (root / stamp).read_text() != owner)):
    sys.exit('Scryer: refusing to replace an unowned /opt/scryer')
os.umask(0o022)
expected = set(sys.argv[2:])
with tempfile.TemporaryDirectory(dir='/opt', prefix='.scryer-stage-') as work:
    staged = Path(work) / 'source'
    staged.mkdir()
    with tarfile.open(fileobj=sys.stdin.buffer, mode='r|') as bundle:
        for member in bundle:
            if member.name not in expected or not member.isfile():
                sys.exit('Scryer: unexpected, duplicate or non-regular archive member')
            expected.remove(member.name)
            dest = staged / member.name
            dest.parent.mkdir(exist_ok=True)
            with dest.open('xb') as out, bundle.extractfile(member) as src:
                shutil.copyfileobj(src, out)
    if expected:
        sys.exit('Scryer: incomplete source archive')
    (staged / 'start.sh').chmod(0o755)
    (staged / stamp).write_text(owner)
    if root.exists():
        # Atomic directory exchange on the VM's local Linux filesystem. The
        # old tree, including removed sources, is then cleaned up under work.
        exchange = ctypes.CDLL(None, use_errno=True).renameat2
        if exchange(-100, os.fsencode(staged), -100, os.fsencode(root), 2) != 0:
            raise OSError(ctypes.get_errno(), 'exchanging Scryer source directories')
    else:
        staged.rename(root)
PY
)
  host_lima shell --workdir=/ scryer sudo -n /usr/bin/python3 -I -c "$installer" "$@"
}

host_run() (
  local mode=$1 platform driver home_mode version token marker lock dir seal yaml path summary status profile i
  local -a perms files
  [[ $EUID != 0 ]] || die 'Run start.sh as your normal user, not with host sudo.'
  platform=$(uname -s)
  case $platform in
    Darwin) driver=vz; perms=(stat -f %Lp);;
    Linux) driver=qemu; perms=(stat -c %a);;
    *) die 'The local worker requires Lima on macOS or Linux.';;
  esac
  [[ ${HOME:-} == /* && -d $HOME && -O $HOME ]] || die 'Set HOME to your own home directory.'
  HOME=$(cd -P -- "$HOME" && pwd -P)
  home_mode=$("${perms[@]}" "$HOME")
  (( (8#$home_mode & 022) == 0 )) || die 'HOME must not be group- or world-writable.'
  export LIMA_HOME="$HOME/.scryer-lima"
  marker=$LIMA_HOME/.owner; lock=$LIMA_HOME/.command-lock; dir=$LIMA_HOME/scryer
  seal=$LIMA_HOME/.created-lima.yaml; yaml=$dir/lima.yaml
  umask 077
  if [[ $mode == stop && ! -e $LIMA_HOME && ! -L $LIMA_HOME ]]; then
    echo 'No local Scryer VM to stop.'; return
  fi
  command -v limactl >/dev/null || die 'Install Lima >= 2.2 (https://lima-vm.io/docs/installation/); macOS needs VZ, Linux needs native QEMU/KVM. No host Docker is used.'
  # Do NOT let even a version check initialize an unverified Lima store.
  if [[ ! -e $LIMA_HOME && ! -L $LIMA_HOME ]]; then
    mkdir -m 700 "$LIMA_HOME" || die "Could not exclusively create $LIMA_HOME; retry."
    token=$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')
    printf 'scryer-local-v1-%s\n' "$token" > "$marker"
  fi
  [[ -d $LIMA_HOME && ! -L $LIMA_HOME && -O $LIMA_HOME && $("${perms[@]}" "$LIMA_HOME") == 700 &&
     -f $marker && ! -L $marker && -O $marker ]] || die "Unowned or non-private $LIMA_HOME; refusing to use it."
  token=$(<"$marker")
  [[ $token =~ ^scryer-local-v1-[0-9a-f]{32}$ ]] || die "Invalid owner marker in $LIMA_HOME."
  mkdir "$lock" 2>/dev/null || die "Another start/stop may be active. If none is running, inspect and move aside the stale $lock."
  trap 'rm -f "$lock/source.tar"; rmdir "$lock"' EXIT
  trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP
  [[ ! -L $LIMA_HOME/_config ]] || die 'Refusing linked Lima configuration.'
  for path in "$LIMA_HOME"/_config/{default,override}.yaml; do
    [[ ! -e $path && ! -L $path ]] || die "Remove unexpected private-store override $path before running Scryer."
  done
  version=$(host_lima --version)
  [[ $version =~ ([0-9]+)\.([0-9]+)\.([0-9]+) &&
     ( ${BASH_REMATCH[1]} -gt 2 || ( ${BASH_REMATCH[1]} -eq 2 && ${BASH_REMATCH[2]} -ge 2 ) ) ]] || die "Lima >= 2.2 is required for plain mode with a static port; found: $version"
  [[ $mode == stop ]] || command -v curl >/dev/null || die 'Install curl to check the host loopback forward.'
  # Do not let Lima reconcile any other instance in our namespace. list -q
  # lists names without loading/running their configurations.
  summary=$(host_lima list -q)
  [[ -z $summary || $summary == scryer ]] || die "Unexpected instance in $LIMA_HOME; refusing to manage this store."
  if [[ ! -e $dir && ! -L $dir ]]; then
    [[ ! -e $seal && ! -L $seal ]] || die "The owned VM directory is missing from $LIMA_HOME. Refusing to replace its disk."
    if [[ $mode == stop ]]; then echo 'No local Scryer VM to stop.'; return; fi
    echo "Creating private Debian 12 VM at $dir ($driver)."
    host_template "$driver" "$token" | host_lima create --name=scryer - || die 'Lima create failed. Check the native VM driver, disk space and Debian image connectivity.'
    [[ -d $dir && ! -L $dir && -f $yaml && ! -L $yaml ]] || die 'Lima did not create the expected configuration.'
    cp "$yaml" "$seal" # Only after our own exclusive create, never on reuse.
    ln "$marker" "$dir/.scryer-owner" # A replacement instance cannot inherit this identity by name.
  fi
  [[ -d $dir && ! -L $dir && -O $dir && -f $yaml && ! -L $yaml && -O $yaml &&
     -f $seal && ! -L $seal && -O $seal && ! -L $dir/.scryer-owner && $marker -ef $dir/.scryer-owner ]] &&
    cmp -s "$seal" "$yaml" || die "Missing ownership record or changed VM configuration at $dir. Refusing to start or stop it."
  profile='{{.Status}}|{{.Message}} {{.VMType}} {{len .Errors}} {{with .Config}}{{.Plain}}'
  profile+=' {{if or .Mounts .AdditionalDisks .Networks .CopyToHost .Env}}shared{{else}}private{{end}}'
  profile+=' {{.Containerd.System}} {{.Containerd.User}} {{.PropagateProxyEnv}} {{.SSH.LoadDotSSHPubKeys}} {{.SSH.ForwardAgent}} {{.SSH.ForwardX11}} {{.SSH.ForwardX11Trusted}}'
  profile+='{{range .PortForwards}} {{.Static}}/{{.Proto}}/{{.HostIP}}:{{.HostPort}}/{{.GuestIP}}:{{.GuestPort}}{{end}}{{end}}'
  summary=$(host_lima list --format "$profile" scryer) || die "Cannot inspect $dir; refusing to use it."
  status=${summary%%|*}
  [[ ${summary#*|} == "$token $driver 0 true private false false false false false false false true/tcp/127.0.0.1:8787/127.0.0.1:8787" ]] || die "Effective Lima configuration is not the owned private profile. Inspect $yaml."
  case $status:$mode in
    Stopped:stop) echo 'Scryer VM is already stopped.'; return;;
    Running:stop) host_lima stop scryer; echo 'Scryer VM stopped; its disk was kept.'; return;;
    Running:*) ;;
    Stopped:*)
      if (: </dev/tcp/127.0.0.1/8787) 2>/dev/null; then die '127.0.0.1:8787 is occupied. Free it, then retry; nothing was stopped.'; fi
      # Unlike `start NAME`, shell --start never creates a default VM when NAME disappears.
      host_lima shell --start --workdir=/ scryer true || die "Could not boot the Scryer VM. Inspect logs in $dir."
      ;;
    *) die "Unexpected Lima state '$status' at $dir; inspect it before retrying.";;
  esac

  # Literal files, not directories or git HEAD: use working-tree edits but
  # never traverse .git, node_modules, credential stores or extra assets.
  files=(start.sh .dockerignore package.json package-lock.json
    broker-client.mjs broker.mjs cache.mjs network.mjs server.mjs site.mjs social-poster.mjs source.mjs timeline.mjs
    live-store.mjs live-publish.mjs live-serve.mjs live-pages.mjs live-preview.mjs
    examples/{card.scroll,greeting.scroll,greeting.gif,knowscam-preview.scroll,family-feud.scroll} public/{links.mjs,site.css,studio.mjs}
    worker/{Dockerfile,seccomp.json,compile.cjs,scryer.parsers,familyFeud.parsers,capture.mjs,capture-browser.mjs,capture-dom.mjs,capture-errors.mjs,capture-media.mjs}
    test/{integration,live-sources}.mjs test/{broker,cache,service,source,timeline,live-store,live-service}.test.mjs)
  for path in examples public worker test; do
    [[ -d $path && ! -L $path ]] || die "Source directory $path missing or linked."
  done
  for path in "${files[@]}"; do
    [[ -f $path && ! -L $path ]] || die "Expected regular, non-link source file: $path"
  done
  COPYFILE_DISABLE=1 TAR_OPTIONS= tar --format=ustar --no-recursion -cf "$lock/source.tar" "${files[@]}"
  host_install_source "$token" "${files[@]}" < "$lock/source.tar"
  host_lima shell --workdir=/ scryer sudo -n bash /opt/scryer/start.sh __guest "$mode"
  for ((i=0; i<10; i++)); do
    if curl -qfs --noproxy '*' --connect-timeout 2 --max-time 3 http://127.0.0.1:8787/assets/links.mjs | cmp -s - public/links.mjs; then
      echo 'Scryer is ready at http://127.0.0.1:8787/'; return
    fi
    sleep 1
  done
  die "Guest is ready but its loopback forward failed. Check port 8787 for conflicts and Lima logs in $dir; no other service was stopped."
)

guest_run() (
  mode=$1
  case "$mode" in start|studio|integration|live) ;; *) die 'Invalid internal guest mode.' ;; esac
  marker=/etc/scryer-local-vm
  [[ $(uname -s) == Linux && $EUID == 0 && $(pwd -P) == /opt/scryer && -O start.sh && ! -L start.sh &&
     -f $marker && ! -L $marker && -O $marker && $(<"$marker") == scryer-local-v1 && -d /run/systemd/system ]] ||
    die 'Internal guest setup requires the managed Scryer VM. Run ./start.sh on the host.'
  systemd-detect-virt --quiet --vm || die 'Guest setup requires a dedicated virtual machine.'
  . /etc/os-release
  [[ $ID == debian && $VERSION_ID == 12 ]] || die 'Guest setup requires Debian 12 Bookworm.'
  deb_arch=$(dpkg --print-architecture)
  # From https://nodejs.org/dist/v24.21.0/SHASUMS256.txt
  case "$deb_arch" in
    amd64) arch=x64; sha=fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6 ;;
    arm64) arch=arm64; sha=6ad1325edbdb5649c379b75a237147a666c95d4f9ae8d340fef2d1575d289ad2 ;;
    *) die "Unsupported Debian architecture: $deb_arch" ;;
  esac
  umask 077
  exec 9>/run/scryer-local-setup.lock
  flock -n 9 || die 'Another Scryer setup or verification is running in this VM.'
  umask 022
  export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin DEBIAN_FRONTEND=noninteractive
  unset DOCKER_HOST DOCKER_CONTEXT SSH_AUTH_SOCK NODE_OPTIONS HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
  state=/var/lib/scryer-local; deps=$state/deps; home=$state/verifier
  install -d -m 0755 "$state" "$deps"
  tmp=$(mktemp -d "$state/.setup.XXXXXXXX"); trap 'rm -rf -- "$tmp"' EXIT
  fetch=(curl -q -fsSL --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 15 --max-time 300)
  units=/run/systemd/system; managed='# Managed by the Scryer local launcher.'
  for role in api broker; do
    unit=scryer-local-$role.service; file=$units/$unit
    if [[ -e $file || -L $file ]] || systemctl cat "$unit" >/dev/null 2>&1; then
      [[ -f $file && ! -L $file && $(systemctl show -p FragmentPath --value "$unit") == "$file" ]] &&
        grep -Fxq "$managed" "$file" || die "Refusing to replace unrelated unit $unit."
      systemctl stop "$unit"
    fi
  done
  if [[ ! -e $state/bookworm-packages ]] || ! command -v runsc >/dev/null; then
    apt-get update
    apt-get install -y --no-install-recommends ca-certificates curl xz-utils git util-linux iproute2 docker.io apparmor cmark
    install -d -m 0755 /etc/apt/keyrings
    "${fetch[@]}" https://gvisor.dev/archive.key -o "$tmp/gvisor.asc"
    install -m 0644 "$tmp/gvisor.asc" /etc/apt/keyrings/scryer-gvisor.asc
    printf 'deb [arch=%s signed-by=/etc/apt/keyrings/scryer-gvisor.asc,6F1DF85E3A71C24918E727D56FC6D554E32BD943] https://storage.googleapis.com/gvisor/releases release main\n' "$deb_arch" > /etc/apt/sources.list.d/scryer-gvisor.list
    apt-get update
    apt-get install -y --no-install-recommends runsc
    systemctl disable docker.service docker.socket containerd.service
    touch "$state/bookworm-packages"
  fi
  [[ -z $(ss -H -ltn 'sport = :8787') ]] || die 'Guest TCP port 8787 is occupied. No unrelated listener was stopped.'
  systemctl start docker.service
  docker=(/usr/bin/docker --host=unix:///var/run/docker.sock --config="$tmp")
  if ! "${docker[@]}" info --format '{{range $name, $_ := .Runtimes}}{{println $name}}{{end}}' | grep -Fxq runsc; then
    runsc install
    systemctl restart docker.service
  fi
  dist=node-v24.21.0-linux-$arch; nodebin=$state/$dist/bin
  if [[ ! -d $state/$dist ]]; then
    "${fetch[@]}" "https://nodejs.org/dist/v24.21.0/$dist.tar.xz" -o "$tmp/node.tar.xz"
    printf '%s  %s\n' "$sha" "$tmp/node.tar.xz" | sha256sum -c -
    tar -xJf "$tmp/node.tar.xz" --no-same-owner -C "$tmp"
    mv "$tmp/$dist" "$state/$dist"
  fi
  export PATH=$nodebin:$PATH
  [[ $("$nodebin/node" --version) == v24.21.0 ]] || die 'Pinned guest Node installation is incomplete.'
  if ! cmp -s package.json "$deps/package.json" || ! cmp -s package-lock.json "$deps/package-lock.json" || [[ ! -f $deps/node_modules/.scryer-ready ]]; then
    rm -f "$deps/node_modules/.scryer-ready"
    cp package.json package-lock.json "$deps/"
    (cd "$deps" && GIT_ALLOW_PROTOCOL=https GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=url.https://github.com/.insteadOf \
      GIT_CONFIG_VALUE_0=ssh://git@github.com/ npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
    touch "$deps/node_modules/.scryer-ready"
  fi
  ln -sfnT "$deps/node_modules" node_modules
  for stage in compile capture; do
    "${docker[@]}" build -f worker/Dockerfile --target "$stage" -t "scryer-$stage:0.1.0" .
  done
  getent group scryer-ipc >/dev/null || groupadd --system scryer-ipc
  id -u scryer-broker >/dev/null 2>&1 || useradd -r -M -g scryer-ipc -G docker -d "$home" -s /usr/sbin/nologin scryer-broker
  id -u scryer-api >/dev/null 2>&1 || useradd -r -M -g scryer-ipc -d /nonexistent -s /usr/sbin/nologin scryer-api
  [[ $(id -u scryer-api) != 0 && $(id -Gn scryer-api) == scryer-ipc && $(id -u scryer-broker) != 0 &&
     $(id -gn scryer-broker) == scryer-ipc && " $(id -Gn scryer-broker) " == *' docker '* ]] || die 'Unexpected Scryer service account privileges.'
  if runuser -u scryer-api -- test -w /var/run/docker.sock; then die 'Public API account must not have Docker access.'; fi
  # Never remove the broker lock or let a unit stop erase its socket directory.
  install -d -m 2710 -o scryer-broker -g scryer-ipc /run/scryer
  origin=http://127.0.0.1:8787; socket=/run/scryer/broker.sock; runpath=$nodebin:/usr/bin:/bin
  [[ $mode != studio ]] || origin=https://scryer.localhost:9443
  for role in broker api; do
    if [[ $role == broker ]]; then entry=broker.mjs; access='ReadWritePaths=/run/scryer'; else entry=server.mjs; access='InaccessiblePaths=/run/docker.sock'; fi
    cat > "$units/scryer-local-$role.service" <<UNIT
$managed
[Unit]
Description=Scryer local $role
After=docker.service
[Service]
Type=exec
User=scryer-$role
WorkingDirectory=/opt/scryer
ExecStart=/usr/bin/env -i PATH=$runpath LANG=C.UTF-8 HOME=/nonexistent SCRYER_SOCKET=$socket PUBLIC_ORIGIN=$origin PORT=8787 $nodebin/node /opt/scryer/$entry
NoNewPrivileges=yes
ProtectHome=yes
ProtectSystem=strict
PrivateTmp=yes
$access
Restart=on-failure
RestartSec=3s
TimeoutStopSec=30s
UNIT
  done
  systemctl daemon-reload
  systemctl start scryer-local-broker.service scryer-local-api.service
  printf 'Waiting for the isolated compiler and PNG/GIF/MP4 self-tests...\n'
  deadline=$((SECONDS+240)); ready=false
  invocation=$(systemctl show scryer-local-broker -p InvocationID --value)
  while (( SECONDS < deadline )); do
    if runuser -u scryer-api -- env -i /usr/bin/curl -qfs --max-time 2 --unix-socket "$socket" http://localhost/engine |
       grep -Eq '^\{"engine":"[0-9a-f]{64}"\}$' && curl -qfs --noproxy '*' --max-time 3 http://127.0.0.1:8787/ -o /dev/null; then ready=true; break; fi
    if systemctl is-failed --quiet scryer-local-broker scryer-local-api ||
       journalctl -q -o cat --no-pager "_SYSTEMD_INVOCATION_ID=$invocation" | grep -Fq 'startup self-test failed'; then break; fi
    sleep 2
  done
  if [[ $ready != true ]]; then
    journalctl -b --no-pager -n 20 -u scryer-local-broker -u scryer-local-api >&2
    die 'Scryer is not ready. Check the guest Docker runtimes, cgroup v2 limits and Chromium user namespaces in the logs above.'
  fi
  [[ $mode != start && $mode != studio ]] || return 0
  install -d -m 0700 -o scryer-broker -g scryer-ipc "$home"
  verify=(runuser -u scryer-broker -- env -i HOME="$home" PATH="$runpath" LANG=C.UTF-8 SCRYER_SOCKET="$socket" PUBLIC_ORIGIN="$origin")
  if [[ $mode == integration ]]; then
    pw=node_modules/playwright-core/cli.js
    stamp=$state/client-deps-$(node -p 'require("playwright-core/package.json").version')
    if [[ ! -f $stamp ]]; then node "$pw" install-deps chromium; touch "$stamp"; fi
    "${verify[@]}" node "$pw" install chromium
  fi
  "${verify[@]}" npm run "test:$mode"
)

case ${1:-start} in
  __guest)
    [[ $# == 2 ]] || die 'Invalid internal launcher arguments.'
    case $2 in start|studio|integration|live) guest_run "$2" ;; *) die 'Invalid guest mode.' ;; esac
    ;;
  *)
    [[ $# -le 1 ]] || { usage >&2; exit 2; }
    case ${1:-start} in
      -h|--help|help) usage ;;
      test) unit_tests ;;
      start|studio|integration|live|stop) host_run "${1:-start}" ;;
      *) usage >&2; exit 2 ;;
    esac
    ;;
esac
