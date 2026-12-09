# Scryer workers

## Description

The compiler turns **one Scroll document** into untrusted HTML, metadata and a timeline in a disposable gVisor container. A different container opens that HTML in a sandboxed Chromium renderer and returns pixels. Its FFmpeg and ffprobe encode and inspect the motion formats; it never loads a job's Node modules. Only the source resolver, outside both workers, retrieves public content.

## Contents

| File | Purpose |
| --- | --- |
| `Dockerfile` | Builds the `compile` and `capture` targets from the artifact root and its npm lockfile. The compiler gets Scroll's dependency tree; capture gets the pinned Playwright runtime and matching full Chromium, packaged Scroll browser assets, DejaVu Sans and FFmpeg. |
| `scryer.parsers`, `compile.cjs` | Register the timeline grammar, restrict compilation to one document and emit `{html,title,description,timeline}`. Both stages use the validator in `../timeline.mjs`. |
| `familyFeud.parsers` | Offline adaptation of the Family Feud microlang. Registered only for the exact import below; not a copy of an example board. |
| `capture.mjs`, `capture-errors.mjs` | Read and validate one compiled document, run the selected format, and emit either a complete result or a bounded error. |
| `capture-browser.mjs`, `capture-dom.mjs` | Check the actual Chromium sandbox, isolate the app from a trusted caption surface, replay actions and sample the viewport. |
| `capture-media.mjs` | Use job-private filenames and fixed encoder arguments; probe dimensions, codec, cadence, frame count, duration and format-specific properties inside the sandbox. |
| `seccomp.json` | Pinned, namespace-enabled syscall policy for the **capture** container. The compiler uses `runsc`, not this Chromium profile. |

## Provision a dedicated Linux VM

Keep personal files, cloud credentials, other tenants' containers and unrelated services off this VM. Install Node 24, npm, `/usr/bin/flock` (util-linux), and Docker Engine with its CLI at `/usr/bin/docker` and local socket at `/var/run/docker.sock`. Use cgroup v2 with CPU quota, PID limits and memory+swap accounting. Register the ordinary `runc` runtime and [gVisor `runsc`](https://gvisor.dev/docs/user_guide/quick_start/docker/). Default runsc settings or `--platform=systrap` are supported; no host networking, alternate root, or cgroup-bypass options. Linux must support unprivileged user namespaces for Chromium; an environment that cannot start its renderer sandbox is not a usable worker.

Use separate accounts. Only the trusted broker needs Docker access (which is effectively root on the VM). The public API account must **not** be root, in the `docker` group, or able to modify the broker, profile, worker images, its service definition or their ancestors. Give the API a dedicated IPC group instead. For example, with existing accounts `scryer-broker`, `scryer-api` and group `scryer-ipc` containing the API account, provision a setgid socket directory at boot:

```sh
sudo install -d -o scryer-broker -g scryer-ipc -m 2710 /run/scryer
```

The broker requires an absolute, canonical path in a directory it owns with no other-user access and no group write. The API needs search permission on that directory and access to its `0660` socket, **not** directory write permission. Install the artifact and npm dependencies in an operator-controlled location. `worker/` is also the broker's empty Docker CLI configuration directory: do not put a Docker `config.json`, credential file or plugin there.

## Build and start

From the **artifact root**, with network available at dependency/image build time only:

```sh
npm ci
docker build -f worker/Dockerfile --target compile -t scryer-compile:0.1.0 .
docker build -f worker/Dockerfile --target capture -t scryer-capture:0.1.0 .
```

The base image is the multi-architecture Node 24.21.0 Bookworm slim digest in the Dockerfile. Stage-specific installation is derived from `package-lock.json`; the build context allowlist excludes your local `node_modules`, `.git`, configuration and credentials. The worker VM needs build-time access to the pinned base, Debian packages, npm/GitHub dependencies and the Playwright Chromium download. Never install dependencies, pull images, or download missing assets for a render request.

Run these as two separately supervised processes in the artifact root:

```sh
# Broker account only
SCRYER_SOCKET=/run/scryer/broker.sock npm run broker

# API account: in scryer-ipc, without Docker access
SCRYER_SOCKET=/run/scryer/broker.sock PUBLIC_ORIGIN=http://127.0.0.1:8787 npm start
```

Keep the canonical socket path stable across restarts. A nonblocking kernel file lock protects exclusive broker restart and stale socket removal. Once exclusive, the broker force-removes jobs labelled for that socket before accepting work. Do not delete the lock file; the kernel releases the lock when the broker dies. Supervise restart after an abnormal exit. On macOS, forward the API's loopback port to this VM; do not substitute a host compiler or host Chromium.

## Readiness and IPC

The broker checks the daemon, local image IDs/labels, profiles and isolation options. It compiles a known document and makes an actual PNG, GIF and MP4 in fresh containers before becoming ready. Every new capture reads the real browser's `chrome://sandbox/` status in a separate context **before** loading application HTML. Layer 1 must be a namespace sandbox; PID namespaces, network namespaces and seccomp-BPF must all be active. Startup failure leaves execution unavailable, not an alternative render path. Restart after fixing the worker configuration; a running broker deliberately does not follow retagged images.

| Local HTTP operation | Request | Successful response |
| --- | --- | --- |
| `GET /engine` | No body | `{"engine":"<64 hex digits>"}`: SHA-256 of the protocol salt, both startup-resolved image IDs and the capture policy digest. |
| `POST /compile` | Strict UTF-8 `text/plain`, up to 256 KiB | Validated compiled JSON, at most 2 MiB. |
| `POST /capture/png`, `/capture/gif`, `/capture/mp4` | `application/json` compiled object, at most 2 MiB | Requested media bytes only, at most 16 MiB. |

All successes include `X-Scryer-Engine` with that same digest. The API can reject a result from a different broker generation. Check readiness as the API account with `curl --unix-socket /run/scryer/broker.sock -i http://localhost/engine`; this does not use TCP. There is no broker HTTP listen port, general Docker endpoint, path input, or option for supplying flags, user IDs, mounts, image tags, credentials or environment. Errors are bounded JSON `{error,message,line?}`, never worker logs or the submitted text. A failed isolation check or unconfirmed cleanup disables execution with `503`.

## Bundled Family Feud import

A standalone `https://scroll.surf/microlangs/familyFeud.parsers` line at the top level selects the baked grammar. The worker substitutes a comment on that same line before fusion. Text in a script, HTML block or comment is left alone. This is not a URL resolver: other parser URLs, local filenames and `import URL` do not gain any import capability. A game's `permalink` and `baseUrl` feed Scroll's own `twitterPlayerMetaTags`; neither opens a file or gives the game control of a Scryer share URL. The worker returns `asHtml` rather than writing the named product.

The parser comes from [Breck Yunits' Scroll source at `b2661307e93547f31c9868d26530843fbe70e207`](https://github.com/breck7/scroll/blob/b2661307e93547f31c9868d26530843fbe70e207/microlangs/familyFeud.parsers). The public import and upstream file had SHA-256 `5382b3aef7407c687bf09d0408de26b5c89c73f5c3a06c2becdd44b2d356c57c`. The author [disclaims copyright to the source code](https://github.com/breck7/scroll/blob/b2661307e93547f31c9868d26530843fbe70e207/LICENSE.md); that disclaimer does not establish redistribution rights to the five third-party recordings.

The vendored copy (SHA-256 `89d0193e3b1f3c3eb6fc57ae28cfa01b22f974ea61ec03c3feda2347b052e35a`) keeps the upstream board, guesses, strikes, scorekeeping and keyboard controls. It fits the controls above the score bar in the 1200 × 630 poster. Original Web Audio cues replace the MP3s; nothing plays on page load, and the game works muted. Guess submits by button or Enter without a form, so it works in the opaque sandbox without `allow-forms`. The compile image omits the unused `scroll/microlangs` directory from the npm package. Do not substitute the npm copy or fetch the upstream parser at render time.

To compile the exact [example](../examples/family-feud.scroll) against a freshly built, healthy broker, run this from the artifact root on the worker as an account with socket access:

```sh
curl -fsS --unix-socket /run/scryer/broker.sock -H 'Content-Type: text/plain' \
  --data-binary @examples/family-feud.scroll http://localhost/compile
```

## Per-job lifecycle

| Limit | Compiler | Capture |
| --- | --- | --- |
| Runtime | `runsc` | `runc` + Chromium's renderer sandbox |
| CPU, PIDs | 1 CPU, 256 PIDs | 1 CPU, 256 PIDs |
| Memory and memory+swap | Both 512 MiB | Both 1 GiB |
| Writable scratch | 32 MiB tmpfs at `/tmp/job`; 4 KiB private shared-memory mount | 384 MiB tmpfs at `/tmp`; 128 MiB private `/dev/shm` |
| External worker deadline | 15 s | 60 s |

The broker reserves one of two worker slots **before** reading a request body. Eight more may wait; overflow is `429` with `Retry-After: 5`. Each invocation uses a new random name, local image ID (`--pull=never`), fixed command, non-root UID/GID 1000, read-only root, private PID/IPC/cgroup namespaces, `--network=none`, `--cap-drop=ALL`, and `no-new-privileges`. There are no job binds, persistent volumes, additional devices, GPU, port publications or host sockets. Docker's own private pseudo-filesystems and standard minimal devices are not application grants. Node starts via `env -i`; the service environment, home, Docker configuration and socket are not passed down. The compiler additionally uses Node's permission flag with reads limited to the baked runtime and scratch, writes to scratch only, and no child, worker or addon grant. This is defense in depth, **not a substitute for gVisor**.

The sequence is **create → inspect → attach/start → inspect exit → remove**. The broker compares the actual command, image, runtime, resource limits, namespaces, security options and mounts *before* sending the job to stdin. No Docker job logs are stored. Stdout is capped as it arrives; stderr is drained without retaining any of it. The broker never opens a filename from a worker. Success requires exit 0 and a validated complete result. Exit 2 must contain only the bounded `invalid_program` diagnostic (only the checked line may be relayed); capture exit 3 with no bytes signals unavailable sandbox prerequisites. On overflow, timeout, disconnect, bad output or normal completion, the broker force-removes the **named container**, not merely the CLI subprocess. It does not release the result before cleanup. Restart reaps that broker's abandoned labelled containers after a crash.

## Capture seccomp provenance

`seccomp.json` comes from Playwright **v1.64.1**, [commit `cfe490d941f992655948eee8fd4fd94e1c4234bf`](https://github.com/microsoft/playwright/blob/cfe490d941f992655948eee8fd4fd94e1c4234bf/utils/docker/seccomp_profile.json), [Apache-2.0](https://github.com/microsoft/playwright/blob/cfe490d941f992655948eee8fd4fd94e1c4234bf/LICENSE). Upstream file SHA-256: `cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849`.

**One local change:** for the single `chroot` syscall rule, replace the creation-time `includes.caps: [CAP_SYS_CHROOT]` predicate with `includes: {}`. With every initial capability dropped, the unmodified filter omitted this syscall entirely and prevented the Chromium zygote from establishing its *own* nested sandbox. Admitting the syscall is not a capability grant: the kernel still checks authority in the relevant user namespace. No other syscall rule changes, and there is no initial `CAP_SYS_CHROOT`, `SYS_ADMIN`, `seccomp=unconfined` or `--no-sandbox`. Local SHA-256: `f922c7c9bfc1ece0b72b244e56dc85756ded002c837fb46054cfd8b275c74b6b`. The broker checks those bytes and the effective Docker security option. Treat changes to the browser, profile or host runtime as requiring a fresh real sandbox/render check.

## Checks

`node --test test/broker.test.mjs` (from the artifact root) exercises admission, a recording CLI boundary, pre-start profile rejection, exit/schema checks, cancellation, deadlines, and mandatory cleanup without executing a compiler or using Docker. It is not proof of Linux enforcement. For that, run `SCRYER_SOCKET=/run/scryer/broker.sock npm run test:integration` as a **trusted test operator on an idle, disposable worker** with both real images built and both services running. This suite inspects real jobs, checks pixels and encoding, pauses a test-owned container to exercise the outside deadline, checks its disappearance and tests the next fresh capture. See the [verification guide](../docs/README.md#verification) for client/browser test prerequisites and live-source checks. Neither passing unit checks nor a running CLI alone establishes worker readiness.

<details>
<summary>License accompanying the Playwright-derived seccomp profile</summary>

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Portions Copyright (c) Microsoft Corporation.
   Portions Copyright 2017 Google Inc.

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

</details>
