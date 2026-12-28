'use strict';

// Shows the installed app's debug log live. Uses the Homey CLI's own sign-in.
const { execFile } = require('node:child_process');

const ARGS = ['api', 'raw', '--json', '--path', '/api/app/com.gpm.ttlock/log'];
const INTERVAL = 5000;
let last = 0;
let failing = false;

function read() {
  execFile('homey', ARGS, { maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
    try {
      if (err) throw new Error(stderr.trim() || stdout.trim() || err.message);
      for (const { time, text } of JSON.parse(stdout)) {
        if (time < last || (time === last && shown.has(text))) continue;
        if (time > last) shown.clear();
        last = time;
        shown.add(text);
        console.log(`${new Date(time).toLocaleTimeString('pt-BR')}  ${text}`);
      }
      failing = false;
    } catch (error) {
      if (!failing) console.error(`Sem resposta do app: ${error.message}`);
      failing = true;
    }
    setTimeout(read, INTERVAL);
  });
}

const shown = new Set();
console.log('Debug do TTLock Monitor. Ctrl+C para sair; o app continua rodando no Homey.\n');
read();
