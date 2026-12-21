import { spawn } from 'node:child_process';

// The IPC guardian reaps its own process group even if the server dies.
const [binary, encodedArgs] = process.argv.slice(2);
if (!process.send || !binary || !encodedArgs) throw new Error('FFmpeg job requires its owning server IPC channel.');
const parsed: unknown = JSON.parse(encodedArgs);
if (!Array.isArray(parsed) || parsed.some((arg) => typeof arg !== 'string')) throw new Error('FFmpeg job requires a fixed string argument array.');
const child = spawn(binary, parsed, { shell: false, detached: true, stdio: ['ignore', 'ignore', 'inherit', 3] });
let stopping = false;
let reaped = false;
let escalation: ReturnType<typeof setTimeout> | undefined;
function signalOwned(signal: NodeJS.Signals) {
  if (!child.pid || reaped) return;
  try { process.kill(-child.pid, signal); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') { console.error('Owned process termination failed', error); process.exitCode = 1; } }
}
function stop() {
  if (stopping) return;
  stopping = true; signalOwned('SIGTERM');
  escalation = setTimeout(() => signalOwned('SIGKILL'), 500);
}
process.once('disconnect', stop);
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
process.once('exit', () => signalOwned('SIGKILL'));
child.on('spawn', () => { if (process.connected) process.send?.({ pid: child.pid }); });
child.on('error', (error: NodeJS.ErrnoException) => { console.error(error.code === 'ENOENT' ? 'FFmpeg is unavailable.' : 'FFmpeg could not start.'); });
child.on('close', (code) => {
  reaped = true;
  clearTimeout(escalation);
  if (process.connected) process.disconnect();
  process.exit(stopping || code === 0 ? 0 : 1);
});
