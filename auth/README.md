# auth/

Local, machine-specific authentication state lives here (`storage-state.json`, written by
`npm start -- login`). It contains live session cookies / tokens.

* It is git-ignored and is never copied into exports (the exporter scans for it).
* File mode is restricted to the current user (0600) where the OS supports it.
* Remove it with `npm start -- clean --auth`.
