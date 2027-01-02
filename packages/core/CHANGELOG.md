# Changelog

## [0.11.0](https://github.com/getargvio/argvio-node/compare/argvio-v0.10.0...argvio-v0.11.0) (2027-01-02)


### Features

* record verdicts, real exit codes and delegated commands once ([f8faa97](https://github.com/getargvio/argvio-node/commit/f8faa97e56b64e6ba6aff5abe992c402de93247b))
* record verdicts, real exit codes and delegated commands once ([281ed1d](https://github.com/getargvio/argvio-node/commit/281ed1d1331501b23ad89277ef7d9862e7c5c3b3))

## [0.10.0](https://github.com/getargvio/argvio-node/compare/argvio-v0.9.0...argvio-v0.10.0) (2026-12-31)


### Features

* let each CLI decide which runs failed ([f0d6195](https://github.com/getargvio/argvio-node/commit/f0d6195350eb40f43ffe893dd1517856c963c4b2))
* let each CLI decide which runs failed ([9cb4e7c](https://github.com/getargvio/argvio-node/commit/9cb4e7c3ef538e0bf84868bdcbaae327ecc8a8ff))
* record the steps of a command and its default flags ([c7c9429](https://github.com/getargvio/argvio-node/commit/c7c942984235830465e31dfce1f2ea4152831680))
* record the steps of a command and its default flags ([4afaca9](https://github.com/getargvio/argvio-node/commit/4afaca96d163a1c2587bbf3825dcfc332b2efe87))

## [0.9.0](https://github.com/getargvio/argvio-node/compare/argvio-v0.8.1...argvio-v0.9.0) (2026-12-11)


### Features

* **core:** record operations handled by long-running processes ([8602ed4](https://github.com/getargvio/argvio-node/commit/8602ed4e0565d39d99cc127348a5ae8b1232df33))
* **core:** record operations handled by long-running processes ([b3cf50f](https://github.com/getargvio/argvio-node/commit/b3cf50f2a4b12de18852806a863c31e3fb4e38fe))
* **core:** service configuration snapshot and sampled gauges ([29e17fe](https://github.com/getargvio/argvio-node/commit/29e17fed4695bc1b2e9326030193b8d37256795a))
* **core:** service configuration snapshot and sampled gauges ([abba9e1](https://github.com/getargvio/argvio-node/commit/abba9e1b30dd140a957e204b64d918e3224b9a92))
* service mode for long-running commands ([2205092](https://github.com/getargvio/argvio-node/commit/22050920354180292f130a92572f7454f97f4b1d))
* service mode for long-running commands ([b5db639](https://github.com/getargvio/argvio-node/commit/b5db639393e39cd2e5082e4a1010a0c1306d3c06))

## [0.8.1](https://github.com/getargvio/argvio-node/compare/argvio-v0.8.0...argvio-v0.8.1) (2026-11-14)


### Bug Fixes

* **deps:** keep vitest on 4.x since 5.x drops the bench API ([7ebb80b](https://github.com/getargvio/argvio-node/commit/7ebb80b7b095d61f0ca7abeb1fc0df6bf305f962))

## [0.8.0](https://github.com/getargvio/argvio-node/compare/argvio-v0.7.0...argvio-v0.8.0) (2026-11-07)


### Features

* **core:** module-level counter, duration and value handles ([87cc41a](https://github.com/getargvio/argvio-node/commit/87cc41a89f9ef9219d059c399318037d2094eb53))
* **core:** module-level counter, duration and value handles ([a2c9a29](https://github.com/getargvio/argvio-node/commit/a2c9a29067fdc9054b35e8474895cd4d680c79dd))

## [0.7.0](https://github.com/getargvio/argvio-node/compare/argvio-v0.6.0...argvio-v0.7.0) (2026-11-02)


### Features

* attach the install id to vendor metrics at basic tier ([43503f7](https://github.com/getargvio/argvio-node/commit/43503f7080b7d87b6593256afe69de2dbe163329))
* attach the install id to vendor metrics at basic tier ([fc5f478](https://github.com/getargvio/argvio-node/commit/fc5f478074a50ed88ea73d24f22a7df3d6785e5b))
* per-run value distributions (cli.value) ([9e80de9](https://github.com/getargvio/argvio-node/commit/9e80de941ab492c5927a2908c8b3719f6c7cf534))
* per-run value distributions (cli.value) ([274bbda](https://github.com/getargvio/argvio-node/commit/274bbdaf5507950ff8d6a76214c22a21be16e7b0))
* typed metric handles with dimensions ([db6aefe](https://github.com/getargvio/argvio-node/commit/db6aefe48f6324fb4b16beabdfd960395597f4d9))
* typed metric handles with dimensions ([a92d5e4](https://github.com/getargvio/argvio-node/commit/a92d5e477836c2184059bd27a3c254d7cc352629))

## [0.6.0](https://github.com/getargvio/argvio-node/compare/argvio-v0.5.0...argvio-v0.6.0) (2026-10-28)


### Features

* add recordDuration for vendor-defined timings ([bc90d42](https://github.com/getargvio/argvio-node/commit/bc90d4239462e5d688f079145312c317febeba42))
* add recordDuration for vendor-defined timings ([ac38229](https://github.com/getargvio/argvio-node/commit/ac38229233ff694f158debd713f0215006fca2b0))
* let vendors report config customization and auth state ([ffcfdc8](https://github.com/getargvio/argvio-node/commit/ffcfdc8ab57d59bc5f20103077fb5db6f0ac8fbf))
* let vendors report config customization and auth state ([304e653](https://github.com/getargvio/argvio-node/commit/304e65335022618a9460c966e456d08a3081a9dd))
* report shell, terminal, TTY and runtime on session start ([a75a3be](https://github.com/getargvio/argvio-node/commit/a75a3bed1604782bebfd22cee9b4cc8c00c357d1))
* report shell, terminal, TTY and runtime on session start ([4721073](https://github.com/getargvio/argvio-node/commit/47210735f31a7fb80423b1ccc76380470f122ae4))
* report unknown-command attempts without user-typed text ([590c473](https://github.com/getargvio/argvio-node/commit/590c473dda1c3cfc0a9ceff9b922a82482a83040))
* report unknown-command attempts without user-typed text ([85b116e](https://github.com/getargvio/argvio-node/commit/85b116e36bea4be372ae76b165c2ac464df85770))

## [0.5.0](https://github.com/getargvio/argvio-node/compare/argvio-v0.4.0...argvio-v0.5.0) (2026-10-19)


### Features

* let vendors report an error reason and product counters ([0ced24b](https://github.com/getargvio/argvio-node/commit/0ced24bcb79a2b743f59521e17841a2215c27027))
* let vendors report an error reason and product counters ([d618ce2](https://github.com/getargvio/argvio-node/commit/d618ce298190d792ceee717d484f52858324977f))

## [0.4.0](https://github.com/getargvio/argvio-node/compare/argvio-v0.3.0...argvio-v0.4.0) (2026-10-18)


### Features

* add recordFeatureActivated to report feature activations ([10e0cf0](https://github.com/getargvio/argvio-node/commit/10e0cf06a9df6a7833144fb42e5d413ee33761d9))
* add recordFeatureActivated to report feature activations ([8c78a42](https://github.com/getargvio/argvio-node/commit/8c78a428491dea3f8d8481cd75704d7980e038bd))
* report binary size and startup overhead on session start ([48090ba](https://github.com/getargvio/argvio-node/commit/48090ba523de6d04b0ba053cd3bc485388d5f1e4))
* report binary size and startup overhead on session start ([4d88e75](https://github.com/getargvio/argvio-node/commit/4d88e75e0d16c149073827b11fad294b80919ed8))
* report peak memory and CPU time per command ([65b6bff](https://github.com/getargvio/argvio-node/commit/65b6bffb76e893f2f3ddf5feb733b6a1c0ea629c))
* report peak memory and CPU time per command ([590fd72](https://github.com/getargvio/argvio-node/commit/590fd729c61f770fcebd9e3b0191c88a5cfa76b2))

## [0.3.0](https://github.com/getargvio/argvio-node/compare/argvio-v0.2.0...argvio-v0.3.0) (2026-10-15)


### ⚠ BREAKING CHANGES

* add command.completed event and install method, tie events to install
* emit the events, spans and attributes the server allowlist expects

### Features

* add command.completed event and install method, tie events to install ([076f307](https://github.com/getargvio/argvio-node/commit/076f307bd8f7edcad897abb4856c15caa11a5dc3))
* emit the events, spans and attributes the server allowlist expects ([2c7547a](https://github.com/getargvio/argvio-node/commit/2c7547ab6b3605488257213d00cb32e816fa5c20))

## [0.2.0](https://github.com/getargvio/argvio-node/compare/argvio-v0.1.0...argvio-v0.2.0) (2026-09-13)


### Features

* bootstrap node sdks ([78ac4c4](https://github.com/getargvio/argvio-node/commit/78ac4c4a2aa3f8732b8d09fc89d71649d27bd59d))
