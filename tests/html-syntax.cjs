const fs = require('fs');
const html = fs.readFileSync('app/src/main/assets/web/index.html', 'utf8');
const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)];
let n = 0;
for (const s of scripts) {
  n += 1;
  try {
    new Function(s[1]);
  } catch (e) {
    console.log('SCRIPT_' + n + '_ERR: ' + e.message);
    process.exit(1);
  }
}
console.log('HTML_SCRIPTS_OK ' + n);
