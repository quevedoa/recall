# Recall for iOS

A native SwiftUI shell around the Recall web app. It shows the server's page full screen in a `WKWebView`;
the web app and server are unchanged.

- Loads `RECALL_SERVER_URL` (set in `project.yml`): the server's HTTPS tailnet name, provided by `tailscale serve`.
- Pinch and double-tap zoom are off. A user script rewrites the page's viewport to `user-scalable=no`, keeping
  `viewport-fit=cover`, and adds `touch-action: manipulation`.
- Safe areas: the web view stops below the status bar, because the web app pads only the bottom and sides with
  `env(safe-area-inset-*)`. The band under the status bar takes the page's `theme-color`. The other edges run to
  the screen edge, and the page receives those insets.
- When the app comes back to the foreground, it reads the server's build stamp from the start of `/app.js`.
  `scripts/build-web.mjs` writes this stamp, and `src/web/debug.ts` logs it as `build=…`. The app compares it with
  the running page's stamp, taken from that log, and reloads if they differ.
- If the server can't be reached (usually because Tailscale is off), an offline screen with Retry appears. The app
  also retries when the network changes, for example when Tailscale connects. If the check fails on returning to
  the foreground, the page underneath is kept, along with anything unsaved in it.
- Links to other sites open in Safari. Edge swipes go back and forward, as in Safari. Safari's Web Inspector can
  attach (Develop menu).

## Build and install

Requires Xcode and [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`).
`Recall.xcodeproj` is generated and not committed.

```sh
cd ios
xcodegen generate
xcodebuild -project Recall.xcodeproj -scheme Recall -destination 'generic/platform=iOS' \
  -derivedDataPath build/DerivedData -allowProvisioningUpdates build
xcrun devicectl list devices
xcrun devicectl device install app --device <device id> build/DerivedData/Build/Products/Debug-iphoneos/Recall.app
```

Signing uses the Personal Team in `project.yml` (`DEVELOPMENT_TEAM`). A Personal Team profile lasts 7 days;
after that, build and install again. The first install needs Developer Mode on the iPhone
(Settings › Privacy & Security). The first launch also needs the developer certificate to be trusted
(Settings › General › VPN & Device Management).

Logs: `log stream --predicate 'subsystem == "com.quevedoa.recall"'` (Console.app shows them for the device).
