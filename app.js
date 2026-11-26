#!/usr/bin/env node
// Alias entry point for hosts that expect "app.js" (cPanel asks for an
// application startup file). The real server lives in server.js.
require("./server.js");
