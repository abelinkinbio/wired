# iOS Shortcuts

Remote start ships off. `REMOTE_START_MODE` is `off`, and the bridge ignores grind commands unless its own switch is also on. A Shortcut that calls arm or confirm gets `remote start is switched off`. Build the two Shortcuts below once the Worker is deployed behind Access. They work with the grinder as it is.

## Control token

Create a second Access service token, separate from the bridge token, and attach it only to the `/control/*` application.

Headers:

    CF-Access-Client-Id: <client id>
    CF-Access-Client-Secret: <client secret>
    Content-Type: application/json

The client secret is shown once. Keep it in the Shortcut, set a reminder to rotate it, and revoke it if the phone is lost.

## Pre-flight

1. Text action: the Worker origin, for example `https://coffee-api.example.com`. Name it `base`.
2. Get Contents of URL: `base/control/status`, GET, headers above.
3. If `status.bridgeOnline` is false, show "Bridge is offline" and stop.
4. Show `status.grinderState` and `status.lastCoffeeAt`.

## Hopper

The grinder has one hopper and cannot tell decaf from regular. When you refill it:

Choose from Menu (Regular / Decaf) → Get Contents of URL → `base/control/hopper`, POST, JSON:

    {"decaf": false, "beanId": "your-bean-slug"}

Use `"decaf": true` for decaf. Grinds that arrive afterwards pick up that flag. The bridge can also stamp it with `HOPPER_DECAF` in its env file if you are not using the Shortcut yet.

curl, with the secret only in your shell, never in the repo:

    curl -s "$BASE/control/status" -H "CF-Access-Client-Id: $CID" -H "CF-Access-Client-Secret: $CSEC"
    curl -s -X POST "$BASE/control/hopper" -H "CF-Access-Client-Id: $CID" -H "CF-Access-Client-Secret: $CSEC" \
      -H "Content-Type: application/json" -d '{"decaf":false,"beanId":"house"}'
