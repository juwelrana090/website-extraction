// Startup file for hosts that load the app by requiring it (Plesk / Phusion Passenger).
// Set WX_UI_USER and WX_UI_PASSWORD in the host's environment, otherwise the dashboard refuses to serve.
const { createDashboard } = require('./dist/ui/server');
const d = createDashboard(process.cwd());
d.server.listen(process.env.PORT || 4173); // Passenger rewrites this to its own socket
