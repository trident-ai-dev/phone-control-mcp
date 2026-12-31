# Trident Android release

The public APK is TridentAdbSmart-3.2.0.apk. TridentAdbSmart-3.0.3.apk is kept as the previous release.

Verify the downloaded APK from the repository root:

    sha256sum -c releases/SHA256SUMS.txt

This distribution APK does not include a Termux control token. The Termux installer creates a per-device token and provisions it into Trident after installation. Do not distribute a personally installed APK if you have not confirmed that it was built without local credentials.
