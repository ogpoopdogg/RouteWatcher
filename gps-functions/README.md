# GPS functions (pollNow, pajApi, driverAlerts)

The Cloud Functions RouteWatcher calls for live van positions and Show Track. Until
2026-11-05 their code was in no repository; this is the code Google had saved for the
deployed `pollNow` (downloaded from Cloud Shell on 2026-11-05, unchanged).

| Function | What RouteWatcher uses it for |
|---|---|
| `pollNow` | While a dispatch page is open and awake: polls PAJ and writes positions to `developer/dispatch_dashboard/drivers`. A shared cooldown in `developer/dispatch_dashboard/poll_state` means several open pages make one upstream call. The van list is read at most once a minute (kept in memory; each van is checked before it is written to). At most 3 instances, none kept running when idle (Justin, 2027-01-02: no extra monthly cost). |
| `pajApi` | `?action=history` for Show Track and the Driver/Vehicle Log (31 days at most per call; the same van and time is shared between screens for 60 s); `?action=devices` (admins only: justin@, desirae@, celeste@ec.com). About a third of a CPU, at most 5 instances. |
| `fleetHuntHistory` | Show Track for FleetHunt vans. **Deleted on 2026-11-05** (no van uses FleetHunt any more); its code and the FleetHunt poll were taken out on 2027-01-02. |
| `driverAlerts` | Driver alerts for the Android app (see `../android-app/README.md`). Runs every minute; with no alert switched on it reads the alert list and stops. With one on, it polls PAJ (same cooldown as `pollNow`), checks each alert (`alerts.js`) and sends a phone notification with Firebase Cloud Messaging. Drive-time alerts call Google's Routes API as the function's service account (no API key). Needs `alerts.js` next to `index.js`. |

**Who may call them.** Every call needs a Firebase sign-in token (`Authorization: Bearer`).
The email must end in @ec.com and be one of the admins (justin@, desirae@, celeste@ec.com) or on RouteWatcher's allowed list
(`developer/dispatch_dashboard/allowed_users`). Anyone else gets 401 or 403. Browsers
are only allowed from https://app.eandccourier.ca.

**Passwords and keys** are not in this code. They are Secret Manager secrets the
functions read at run time: `PAJ_EMAIL`, `PAJ_PASSWORD` (`FLEETHUNT_KEY` is no longer used).

**Deployed versions differ.** The live `pajApi` was deployed from an older copy of this
file (same `pajApi` code, but that copy also defined the scheduled pollers `pollPaj` and
`pollFleetHunt`, which were removed on 2026-10-04 when `pollNow` replaced them).
Redeploying from this folder would make them match.

They run as the project's default compute service account, like the other functions.

**Tests.** `node --test alerts.test.js` checks the alert rules (distance, when drive time is asked, the
notification text).

**Deploying.** Deploy these by name so nothing else in the project is touched:
`firebase deploy --only functions:pollNow,functions:pajApi,functions:driverAlerts`
