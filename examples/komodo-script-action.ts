// Paste into a Komodo Action. List the servers approved for script execution.
const allowedServers = new Set(["replace-with-server-name"]);
const { server, directory, code } = ARGS;
if (typeof server !== "string" || !allowedServers.has(server)) {
  throw new Error("Server is not approved for script execution.");
}
if (typeof directory !== "string" || !directory.startsWith("/") ||
    typeof code !== "string" || !code.trim()) {
  throw new Error("An absolute working directory and script are required.");
}

const encode = (value: string) => btoa(String.fromCharCode(...new TextEncoder().encode(value)));
const decode = (value: string) => `"$(printf %s '${encode(value)}' | base64 -d)"`;
const command = "(cd -- " + decode(directory) + " && bash -c " + decode(code) + ")";
let exitCode: number | undefined;
await komodo.execute_server_terminal({
  server,
  terminal: "komodoci-script",
  command,
  init: { command: "bash" },
}, {
  onLine: line => console.log(line),
  onFinish: code => { exitCode = Number(code); },
});
if (exitCode !== 0) throw new Error("Script did not complete successfully. Exit code: " + exitCode);
