# Privacy and diagnostics

T3 Code Safe keeps server and desktop diagnostic traces on the machine that produced them.
The build omits product analytics, crash uploads, OpenTelemetry export, build statistics
uploads, and provider feedback uploads. The Agent feedback feature stores reports locally.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). Turn it off directly on the host if you don't want it.
