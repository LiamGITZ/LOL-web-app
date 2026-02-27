#!/usr/bin/env node
"use strict";

const path = require("path");
const { spawn } = require("child_process");

const scriptPath = path.join(__dirname, "count-firebase-matches.js");
const child = spawn(process.execPath, [scriptPath, "zen#fun", "americas"], {
  stdio: "inherit"
});

child.on("exit", (code) => {
  process.exit(code ?? 1);
});

child.on("error", (error) => {
  console.error(error);
  process.exit(1);
});
