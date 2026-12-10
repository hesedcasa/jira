# Changelog

## [1.5.1](https://github.com/hesedcasa/jira/compare/v1.5.0...v1.5.1) (2026-12-10)


### 🛠️ Fixes

* use pull_request trigger for PR title validation ([8f1ff51](https://github.com/hesedcasa/jira/commit/8f1ff5136cc6d233a62e268816fabeedd3b0c98f))

## [1.5.0](https://github.com/hesedcasa/jira/compare/v1.4.0...v1.5.0) (2026-12-01)


### 🎉 Features

* **issue:** add move command via bulk-move endpoint ([#215](https://github.com/hesedcasa/jira/issues/215)) ([f66b0ad](https://github.com/hesedcasa/jira/commit/f66b0adeaf96af2d5c1bc3d2f64468ebc02e817d))

## [1.4.0](https://github.com/hesedcasa/jira/compare/v1.3.3...v1.4.0) (2026-10-18)


### 🎉 Features

* **issue:** read long text from a file instead of argv ([#186](https://github.com/hesedcasa/jira/issues/186)) ([a271865](https://github.com/hesedcasa/jira/commit/a271865d51670471ddaf99fd91e1e630b4c1f657))


### 🛠️ Fixes

* **api:** restore jira.js 6.3 wire contract and pin host exit codes ([#190](https://github.com/hesedcasa/jira/issues/190)) ([f7e0d2c](https://github.com/hesedcasa/jira/commit/f7e0d2c035bdb166314d666093a93bc1fcf0d3b0))
* **markdown:** close bold before a line break the next line doesn't continue ([#188](https://github.com/hesedcasa/jira/issues/188)) ([66aa2f7](https://github.com/hesedcasa/jira/commit/66aa2f765008d4df06c583341ece72886f73ef5f))

## [1.3.3](https://github.com/hesedcasa/jira/compare/v1.3.2...v1.3.3) (2026-10-05)


### 🛠️ Fixes

* **ci:** add e2e step timeouts and strip credentials from build and pack ([#173](https://github.com/hesedcasa/jira/issues/173)) ([a578d3d](https://github.com/hesedcasa/jira/commit/a578d3d898f44e6f1d93670748b84a200907ff4e))

## [1.3.2](https://github.com/hesedcasa/jira/compare/v1.3.1...v1.3.2) (2026-10-05)


### 🛠️ Fixes

* **ci:** gate e2e to the default branch and sweep in a separate job ([#171](https://github.com/hesedcasa/jira/issues/171)) ([410b8b1](https://github.com/hesedcasa/jira/commit/410b8b14dc5bb3a2778704423e4d031f3e23e627))

## [1.3.1](https://github.com/hesedcasa/jira/compare/v1.3.0...v1.3.1) (2026-10-05)


### 🛠️ Fixes

* **ci:** keep install-time edits and the client secret away from credentials ([#169](https://github.com/hesedcasa/jira/issues/169)) ([fb44a1f](https://github.com/hesedcasa/jira/commit/fb44a1f99268c2d7c4c178f2fe3af2baf017b3d9))

## [1.3.0](https://github.com/hesedcasa/jira/compare/v1.2.1...v1.3.0) (2026-10-05)


### 🎉 Features

* let e2e script fetch credentials with an Infisical machine identity ([a499c5c](https://github.com/hesedcasa/jira/commit/a499c5cc6d210dffc9b73a58bc7343d47d0e7a49))

## [1.2.1](https://github.com/hesedcasa/jira/compare/v1.2.0...v1.2.1) (2026-10-04)


### 🛠️ Fixes

* **issue:** create links in the documented direction ([#158](https://github.com/hesedcasa/jira/issues/158)) ([f6cd952](https://github.com/hesedcasa/jira/commit/f6cd95271186bfccf2e27fadca8b86041d950286))

## [1.2.0](https://github.com/hesedcasa/jira/compare/v1.1.1...v1.2.0) (2026-09-28)


### 🎉 Features

* **issue:** add --text-fields for literal string values on create and update ([#156](https://github.com/hesedcasa/jira/issues/156)) ([c305311](https://github.com/hesedcasa/jira/commit/c3053118eeeedeb71d7a4f873babf6999f3fabaa))

## [1.1.1](https://github.com/hesedcasa/jira/compare/v1.1.0...v1.1.1) (2026-09-28)


### 🛠️ Fixes

* **issue:** convert ADF bodies to markdown without losing code or escaping text ([#154](https://github.com/hesedcasa/jira/issues/154)) ([2c25f29](https://github.com/hesedcasa/jira/commit/2c25f293a043c8a6f1784b97c9d63bc14167b253))

## [1.1.0](https://github.com/hesedcasa/jira/compare/v1.0.1...v1.1.0) (2026-09-21)


### 🎉 Features

* add jira issue link command ([#147](https://github.com/hesedcasa/jira/issues/147)) ([0d910ae](https://github.com/hesedcasa/jira/commit/0d910ae709a7b2cbe42bdef06ea17fe1e88b4372))

## [1.0.1](https://github.com/hesedcasa/jira/compare/v1.0.0...v1.0.1) (2026-09-03)


### 🛠️ Fixes

* exit non-zero on API failures, preserve code fences, and return all query matches ([#131](https://github.com/hesedcasa/jira/issues/131)) ([66386d6](https://github.com/hesedcasa/jira/commit/66386d6a4911808aa4dcc3e3c8ebdcaccc7c51f6))

## [1.0.0](https://github.com/hesedcasa/jira/compare/v0.11.2...v1.0.0) (2026-08-25)


### ⚠ BREAKING CHANGES

* migrate to jira.js 6 ([#125](https://github.com/hesedcasa/jira/issues/125))

### 🎉 Features

* migrate to jira.js 6 ([#125](https://github.com/hesedcasa/jira/issues/125)) ([d65f676](https://github.com/hesedcasa/jira/commit/d65f676ba929ba1f5a272de3149aa3e168a381d1))

## [0.11.2](https://github.com/hesedcasa/jira/compare/v0.11.1...v0.11.2) (2026-08-12)


### 🛠️ Fixes

* preserve single newlines as line breaks in markdown to ADF conversion ([#118](https://github.com/hesedcasa/jira/issues/118)) ([d653c0b](https://github.com/hesedcasa/jira/commit/d653c0bc895322b30f6715749970e653261058c7))

## [0.11.1](https://github.com/hesedcasa/jira/compare/v0.11.0...v0.11.1) (2026-08-11)


### ♻️ Chores

* upgrade ESLint and fix TypeScript compilation errors ([#116](https://github.com/hesedcasa/jira/issues/116)) ([20056e3](https://github.com/hesedcasa/jira/commit/20056e395a9fb3059720e8a96b8fdbadf385ba35))

## [0.11.0](https://github.com/hesedcasa/jira/compare/v0.10.3...v0.11.0) (2026-07-30)


### 🎉 Features

* add HTTP/HTTPS proxy support for Jira and Agile API clients ([#108](https://github.com/hesedcasa/jira/issues/108)) ([d8fb6f5](https://github.com/hesedcasa/jira/commit/d8fb6f58e5bb64b5c7f1c67be4bd721c120985f7))
* upgrade @hesed/plugin-lib to 0.11.0 ([18a22df](https://github.com/hesedcasa/jira/commit/18a22df0f7954b0d68a83a2317687a49739c6e32))
* upgrade @hesed/plugin-lib to 0.12.0 ([d05cf3d](https://github.com/hesedcasa/jira/commit/d05cf3dab8769d9ed565a199a7c9fb9f94617d73))

## [0.10.3](https://github.com/hesedcasa/jira/compare/v0.10.2...v0.10.3) (2026-06-26)


### ♻️ Chores

* rename command files to index.ts and add topic descriptions ([#95](https://github.com/hesedcasa/jira/issues/95)) ([2a8f196](https://github.com/hesedcasa/jira/commit/2a8f196bbc8e286633f7acbaad9c14c086f85ea3))

## [0.10.2](https://github.com/hesedcasa/jira/compare/v0.10.1...v0.10.2) (2026-06-25)


### ♻️ Chores

* introduce BaseCommand to centralize run() return and JSON output ([#89](https://github.com/hesedcasa/jira/issues/89)) ([6ac7539](https://github.com/hesedcasa/jira/commit/6ac7539f4f0088db7ee14e36996eadea8e675fa9))

## [0.10.1](https://github.com/hesedcasa/jira/compare/v0.10.0...v0.10.1) (2026-06-05)


### 🛠️ Fixes

* pass jira-config.json to createProfileManager in all commands ([f9284e2](https://github.com/hesedcasa/jira/commit/f9284e2d5171f4e3861fc647c46ea31f24fa0794))

## [0.10.0](https://github.com/hesedcasa/jira/compare/v0.9.0...v0.10.0) (2026-06-04)


### 🎉 Features

* upgrade @hesed/plugin-lib to v0.9.0 and pass configFile to auth commands ([7143a2d](https://github.com/hesedcasa/jira/commit/7143a2d23d54493bfc8884a81c9bbd605135699d))

## [0.9.0](https://github.com/hesedcasa/jira/compare/v0.8.1...v0.9.0) (2026-05-27)


### 🎉 Features

* add auth delete command to clear saved credentials ([#73](https://github.com/hesedcasa/jira/issues/73)) ([7d5319a](https://github.com/hesedcasa/jira/commit/7d5319a9cc325c3d7e5860264d998785d9cbeb47))


### ♻️ Chores

* migrate auth commands and format to @hesed/plugin-lib ([#72](https://github.com/hesedcasa/jira/issues/72)) ([e0b496d](https://github.com/hesedcasa/jira/commit/e0b496d8be51f5a75adda8bec1b5e88657f1f742))

## [0.8.1](https://github.com/hesedcasa/jira/compare/v0.8.0...v0.8.1) (2026-05-14)


### 🛠️ Fixes

* use outputJSON instead of writeJSON to create missing directories ([#66](https://github.com/hesedcasa/jira/issues/66)) ([c007561](https://github.com/hesedcasa/jira/commit/c0075619136004ec32a661d6c66a6da69cb87fb6))

## [0.8.0](https://github.com/hesedcasa/jira/compare/v0.7.1...v0.8.0) (2026-05-11)


### 🎉 Features

* add --parent flag to comment command for threaded replies ([#64](https://github.com/hesedcasa/jira/issues/64)) ([04df65d](https://github.com/hesedcasa/jira/commit/04df65d38351dc959ffd586947674856fe0cdb92))

## [0.7.1](https://github.com/hesedcasa/jira/compare/v0.7.0...v0.7.1) (2026-05-10)


### 🛠️ Fixes

* validate profile exists in auth update and consolidate eslint config ([#62](https://github.com/hesedcasa/jira/issues/62)) ([37533ba](https://github.com/hesedcasa/jira/commit/37533bac5d9e4a9754128c53834a6914b6d3251a))

## [0.7.0](https://github.com/hesedcasa/jira/compare/v0.6.1...v0.7.0) (2026-05-10)


### 🎉 Features

* add multi-profile authentication support ([#60](https://github.com/hesedcasa/jira/issues/60)) ([030d8f5](https://github.com/hesedcasa/jira/commit/030d8f5227f8db191a284c78195a86bca05b444d))

## [0.6.1](https://github.com/hesedcasa/jira/compare/v0.6.0...v0.6.1) (2026-04-28)


### 🛠️ Fixes

* correct command examples with wrong argument order and missing arguments ([#50](https://github.com/hesedcasa/jira/issues/50)) ([37c6373](https://github.com/hesedcasa/jira/commit/37c6373201698cd00d7f5d0164a290a47dcdb8b1))

## [0.6.0](https://github.com/hesedcasa/jira/compare/v0.5.0...v0.6.0) (2026-04-22)


### 🎉 Features

* support OAuth2 access token authentication alongside basic auth ([#43](https://github.com/hesedcasa/jira/issues/43)) ([3e57b6c](https://github.com/hesedcasa/jira/commit/3e57b6c683245cd7dec0b3d0b3a346b3ee9366cf))

## [0.5.0](https://github.com/hesedcasa/jira/compare/v0.4.0...v0.5.0) (2026-03-30)


### 🎉 Features

* add issue dev command to fetch development detail from Jira ([#29](https://github.com/hesedcasa/jira/issues/29)) ([865ca12](https://github.com/hesedcasa/jira/commit/865ca1234939c28d61389880b62c5157068961b4))

## [0.4.0](https://github.com/hesedcasa/jira/compare/v0.3.0...v0.4.0) (2026-03-27)


### 🎉 Features

* dynamically detect ADF fields when updating issues ([#27](https://github.com/hesedcasa/jira/issues/27)) ([a8c7dbe](https://github.com/hesedcasa/jira/commit/a8c7dbe30da71f99dd2623e7bbf906e552d581fa))

## [0.3.0](https://github.com/hesedcasa/jira/compare/v0.2.1...v0.3.0) (2026-03-19)


### 🎉 Features

* add --attach flag to issue comment command for inline media ([#16](https://github.com/hesedcasa/jira/issues/16)) ([c6bf86b](https://github.com/hesedcasa/jira/commit/c6bf86bdd01ed54e068794d650dbbcfec54cf2b0))

## [0.2.1](https://github.com/hesedcasa/jira/compare/v0.2.0...v0.2.1) (2026-03-04)


### 🛠️ Fixes

* remove unused oclif plugin ([bba39ee](https://github.com/hesedcasa/jira/commit/bba39ee1277419f26b5132b3a5a6bf50097ffab8))

## [0.2.0](https://github.com/hesedcasa/jira/compare/v0.1.0...v0.2.0) (2026-02-27)


### 🎉 Features

* initial commit ([8897fcd](https://github.com/hesedcasa/jira/commit/8897fcd106308fda545af023813e3752b8ca0265))

## Changelog


All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
