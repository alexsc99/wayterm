// Test server for logins that an unprivileged sshd cannot check. Uses the desktop app's ssh2.
// Usage: node login-server.cjs <host key file> <scenario as JSON>
//   steps: logins needed one after the other, [{ method, password } | { method, rounds: [{ name, text, prompts, answers }] }]
//     with wait: milliseconds until the server goes on, as if the login had to be confirmed in an app;
//     a round may have a wait of its own
//   also: methods that are offered in every step but never succeed
//   hangUp | giveUp: milliseconds after a question until the connection or only the attempt is ended
//   tries: refused attempts after which the server hangs up, like OpenSSH with MaxAuthTries
//   sessions: how many of them a connection may open, like OpenSSH with MaxSessions
//   mute: number of the first connection on which the server hangs up instead of answering the login
//   noSession: hangs up instead of opening one
//   stuck: milliseconds after which the first connection is lost, without an answer to its request for a shell
// After any input the shell prints all attempts, such as [["password","x"],["keyboard-interactive","x","123456"]],
// and exits; after "drop" the connection is lost instead.
const fs = require('fs');
const net = require('net');
const { Server } = require('ssh2');

const [, , hostKey, json] = process.argv;
const { steps, also = [], hangUp, giveUp, tries, sessions, mute, noSession, stuck } = JSON.parse(json);
let connections = 0;

const server = new Server({ hostKeys: [fs.readFileSync(hostKey)] }, (client) => {
  const number = ++connections;
  const attempts = [];
  let next = 0;
  let refused = 0;
  client.on('error', () => {});
  client.on('authentication', (ctx) => {
    const step = steps[next];
    // Only asks for the methods; OpenSSH does not count it as an attempt either.
    if (ctx.method === 'none') return ctx.reject([...also, step.method]);
    const refuse = (partial = false) => {
      if (!partial) refused += 1;
      if (refused === tries) client.end();
      else ctx.reject([...also, steps[next].method], partial);
    };
    const finish = (isRight) => {
      if (number >= mute) return client._sock.destroy();
      if (!isRight) return refuse();
      next += 1;
      if (next < steps.length) return refuse(true);
      ctx.accept();
    };
    const given = [ctx.method];
    attempts.push(given);
    if (ctx.method === 'password') given.push(ctx.password);
    if (ctx.method !== step.method) return refuse();
    if (ctx.method === 'publickey') return finish(true);
    if (ctx.method === 'password') return finish(ctx.password === step.password);

    // Like PAM: all questions are asked before the server says whether the answers were right.
    let isRight = true;
    const ask = ([round, ...rest]) => {
      if (!round) return setTimeout(() => finish(isRight), step.wait);
      const { name, text, prompts = [], answers = [], wait = 0 } = round;
      ctx.prompt(prompts.map((prompt) => (typeof prompt === 'string' ? { prompt, echo: false } : prompt)), name, text, (given_) => {
        given.push(...given_);
        isRight = isRight && JSON.stringify(given_) === JSON.stringify(answers);
        setTimeout(() => ask(rest), wait);
      });
      if (prompts.length > 0 && hangUp) setTimeout(() => client._sock.destroy(), hangUp);
      if (prompts.length > 0 && giveUp) setTimeout(() => refuse(), giveUp);
    };
    ask(step.rounds);
  });
  let opened = 0;
  client.on('session', (accept, reject) => {
    if (noSession) return client._sock.destroy();
    if (opened === sessions) return reject();
    opened += 1;
    const session = accept();
    session.on('pty', (acceptPty) => {
      if (stuck && number === 1) setTimeout(() => client._sock.destroy(), stuck);
      else acceptPty();
    });
    session.on('shell', (acceptShell) => {
      const stream = acceptShell();
      stream.once('data', (data) => {
        if (String(data) === 'drop') return client._sock.destroy();
        stream.write(JSON.stringify(attempts));
        stream.exit(0);
        stream.end();
      });
    });
  });
  // Jump host
  client.on('tcpip', (accept, reject, { destIP, destPort }) => {
    const socket = net.connect(destPort, destIP, () => {
      const channel = accept();
      channel.on('error', () => {});
      socket.pipe(channel).pipe(socket);
    });
    socket.on('error', () => client.end());
  });
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
