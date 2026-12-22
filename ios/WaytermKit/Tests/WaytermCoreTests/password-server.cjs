// Test server for password logins, which an unprivileged sshd cannot check. Uses the desktop app's ssh2.
// Usage: node password-server.cjs <host key file> <password|keyboard-interactive>
const fs = require('fs');
const { Server } = require('ssh2');

const [, , hostKey, method] = process.argv;
const server = new Server({ hostKeys: [fs.readFileSync(hostKey)] }, (client) => {
  client.on('error', () => {});
  client.on('authentication', (ctx) => {
    if (ctx.method !== method) return ctx.reject([method]);
    const check = (password) => (ctx.username === 'tester' && password === 'richtig' ? ctx.accept() : ctx.reject([method]));
    if (method === 'password') return check(ctx.password);
    // PAM style: an empty round without prompts before the password prompt.
    ctx.prompt([], () => ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers) => check(answers[0])));
  });
  client.on('session', (accept) => {
    const session = accept();
    session.on('pty', (acceptPty) => acceptPty());
    session.on('shell', (acceptShell) => {
      const stream = acceptShell();
      stream.write('willkommen');
      stream.exit(0);
      stream.end();
    });
  });
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
