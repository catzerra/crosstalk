// Loaded with --import before `mnemos login` (see mnemos.js): stops the CLI's own `cmd /c start <url>`,
// which cuts the sign-in address at the first "&". Crosstalk Desktop opens the full address instead.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const isOpen = (cmd, args) => /(^|[\\/])cmd(\.exe)?$/i.test(String(cmd)) && Array.isArray(args) && args.some((a) => String(a).toLowerCase() === 'start');
for (const fn of ['spawn', 'execFile']) {
  const orig = cp[fn];
  cp[fn] = function (cmd, args, ...rest) {
    if (isOpen(cmd, args)) return orig.call(this, process.execPath, ['-e', ''], { stdio: 'ignore', env: { ELECTRON_RUN_AS_NODE: '1' } });
    return orig.call(this, cmd, args, ...rest);
  };
}
const origExec = cp.exec;
cp.exec = function (command, ...rest) {
  if (/^\s*(cmd(\.exe)?\s+\/c\s+)?start\s/i.test(String(command))) return origExec.call(this, 'rem', ...rest);
  return origExec.call(this, command, ...rest);
};
syncBuiltinESMExports();
