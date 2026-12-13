# Contributing

1. Open an issue describing the problem or proposed change without personal data or credentials.
2. Keep changes small and include regression tests for behavioral changes.
3. Run `npm test`, `npm run doctor` (where the Android device is available), and relevant syntax/build checks.
4. For Trident Android changes, build with a local key/token; never include `.build`, `dist`, `.jks`, passphrase or generated `LocalBuildConfig.java` files.
5. Preserve the one-action-then-observe control contract and loopback-only bridge restriction.
6. Do not add telemetry, cloud uploads or extra permissions without documenting the reason and privacy impact.

By submitting a contribution, you agree that it may be distributed under the repository's MIT License.
