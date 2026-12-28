# Changelog

## [0.5.0](https://github.com/binarysquadd/truss/compare/v0.4.0...v0.5.0) (2026-12-28)


### Features

* make managed Postgres failover safe and visible ([5eedbfd](https://github.com/binarysquadd/truss/commit/5eedbfd45d1da64e2b607ec8b617a7ea474d77c2))
* make observability work with any OpenTelemetry backend ([ccb34ba](https://github.com/binarysquadd/truss/commit/ccb34ba4b373b0d1ee8d4781e62bdf2dee6ddcd9))
* **mcp:** expand to 40 tools with enforced read-only SQL and operator support ([92bb3eb](https://github.com/binarysquadd/truss/commit/92bb3ebfd2775d46d3d7c797e479269d03bcd898))
* one database per organization for the console and API keys, and working scheduled backups ([ecfff56](https://github.com/binarysquadd/truss/commit/ecfff567d38aa6dbaf4b06c7ff0ff69724325986))
* **operator:** restore managed Postgres to a chosen moment ([937a31d](https://github.com/binarysquadd/truss/commit/937a31d40fff0d220a87d8364c267fbc51f3af80))


### Bug Fixes

* **api:** close realtime connections when the server shuts down ([e98c8e1](https://github.com/binarysquadd/truss/commit/e98c8e1443422712f763cacadaab2d0eda25e6ec))
* **api:** create the anon/authenticated RLS roles on the main database at startup ([ffc0c85](https://github.com/binarysquadd/truss/commit/ffc0c851d3984e0f300d18634ab544a2fdd3095d))
* **api:** declare telemetry packages and adapt to OpenTelemetry 3 ([f1bcf1d](https://github.com/binarysquadd/truss/commit/f1bcf1d8259adada434541fd1385ffc021c61c22))
* **api:** keep presence inside each organization ([4d4a563](https://github.com/binarysquadd/truss/commit/4d4a56321cefa75fdc0ff71e99df16cd186de5aa))
* **api:** never let realtime or webhooks fail a write ([f9c87aa](https://github.com/binarysquadd/truss/commit/f9c87aa02fd88acf7aa4a8c39986cfe51a6cc7ae))
* **api:** pin Alpine 3.24 so the image builds again ([25502d8](https://github.com/binarysquadd/truss/commit/25502d8685b344045b9392a826478b598235bb9a))
* **api:** send realtime events only to the organization that subscribed ([46f00c1](https://github.com/binarysquadd/truss/commit/46f00c1d513f2c18b3a820976f3d9e51a384c8d1))
* **dashboard:** ask for email templates once ([dc66c0f](https://github.com/binarysquadd/truss/commit/dc66c0f87c80749287c351cd2c85a00bc4dc5840))
* finish the dashboard unprivileged-nginx migration to :8080 ([ebf2960](https://github.com/binarysquadd/truss/commit/ebf296075e028329bc980b59d130e0f4a8c0cb52))
* harden outgoing webhooks, upload limits and email templates; finish multipart uploads ([61990fe](https://github.com/binarysquadd/truss/commit/61990fe61c2583049f1be4f19b77965304bb007c))
* install one matching version of the Compose file and images ([04001f5](https://github.com/binarysquadd/truss/commit/04001f5a8bc7696b550b269aed3c989374e91677))
* keep the installer working until the next release is out ([792ff92](https://github.com/binarysquadd/truss/commit/792ff92065aec20d1a2d3e12e07e645f3bce975a))
* let large dashboard uploads finish by not signing an empty checksum ([b7014d5](https://github.com/binarysquadd/truss/commit/b7014d54a3c4084e6bb6cc7701f72fdea73f56df))
* make file storage and password recovery work in the dashboard ([29964c8](https://github.com/binarysquadd/truss/commit/29964c875138de69f91b34ad5242c841a6273743))
* make password recovery work ([fd2ed62](https://github.com/binarysquadd/truss/commit/fd2ed62a6a8ba7d8fc49682f8c2d652d708de50e))
* say how to restore to a point in time instead of pretending to ([7a1389f](https://github.com/binarysquadd/truss/commit/7a1389f497b628d31328b13eb92c3a53d5537621))
* verify user tokens, make backups work and serve the SQL editor locally ([edacaf5](https://github.com/binarysquadd/truss/commit/edacaf5e4d5b004e2fab85afc818684f1a4e966e))

## [0.4.0](https://github.com/binarysquadd/truss/compare/v0.3.0...v0.4.0) (2026-10-21)


### Features

* **api:** DevDrop sample app exercising every platform feature ([125e797](https://github.com/binarysquadd/truss/commit/125e79788c8fe84fcc93cab63c68bcf79cd30bfc))
* **api:** per-tenant RLS enforcement + schema advisor (B3 / closes C1) ([d676d6a](https://github.com/binarysquadd/truss/commit/d676d6a21258642bd77bd17ab35c3aa09755054b))
* **operator:** admission + conversion webhooks and the v1beta1 API ([9c6a04f](https://github.com/binarysquadd/truss/commit/9c6a04f4089cf68c9e8447768797aab31ce2469f))
* **operator:** emit Kubernetes Events on reconcile transitions ([8051d9d](https://github.com/binarysquadd/truss/commit/8051d9dbc872d08e61dc2f0bf02420da65d73860))
* **operator:** grant the managed-PG app role CREATEROLE for tenant RLS ([b45b177](https://github.com/binarysquadd/truss/commit/b45b177be23879b5ccd68fbc22ceda2a014d7a4a))
* **operator:** managed dependencies, secret generation, and backups/PITR ([ba9f93b](https://github.com/binarysquadd/truss/commit/ba9f93bab4e1f08fa820cdeca15128bd0c97b102))
* **operator:** pre-roll migration Job (migrate-then-switch) ([1ab4c2e](https://github.com/binarysquadd/truss/commit/1ab4c2eb18718e9a329b8cab42aa5d9b31a1e1d1))
* **operator:** run the operator itself HA (2 replicas + fast failover) ([65e31e3](https://github.com/binarysquadd/truss/commit/65e31e3ecb3bae7dcd7884ceaa73f6ceab4e093d))


### Bug Fixes

* **api:** schema bootstrap, safe branch clone, ship pg client ([921a7ce](https://github.com/binarysquadd/truss/commit/921a7ce80c9fcdf710f3f2a54c48d6a77aced06f))
* **api:** security hardening across the API surface ([9491a67](https://github.com/binarysquadd/truss/commit/9491a6765d790238818011844576b61298ef9310))
* harden self-host infra and make the dashboard operator-ready ([fba2a2c](https://github.com/binarysquadd/truss/commit/fba2a2c90b7c5d58fae0d2630004bd8d4dc0fdc8))
* **operator:** security hardening, buildable image, and dashboard wiring ([c969824](https://github.com/binarysquadd/truss/commit/c9698240358b9d6d974329a076a54838867649bb))

## [0.3.0](https://github.com/binarysquadd/truss/compare/v0.2.0...v0.3.0) (2026-07-23)


### Features

* operator, unified OpenTelemetry observability, and prod-grade release pipeline ([6694970](https://github.com/binarysquadd/truss/commit/66949707aa87f4c2175288c679bd6691267392b9))
