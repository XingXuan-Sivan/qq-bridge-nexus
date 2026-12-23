import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogStore } from '../observability/log-store.mjs';
import { collectProcess } from '../observability/log-channel.mjs';
import { terminalWriter } from '../observability/log-format.mjs';

export async function startStandalone({ root = fileURLToPath(new URL('../../', import.meta.url)),
    entry = path.join(root,'src','bridge-runtime.js'), args = process.argv.slice(2), output = terminalWriter() } = {}) {
  const store = createLogStore({ root:path.join(root,'state','logs'), output });
  const child = spawn(process.execPath,[entry,...args], {
    cwd: root, stdio:['inherit','pipe','pipe','ipc'], windowsHide:true, env:process.env,
  });
  const {run,closed} = collectProcess(child,store,'nexus',{bridge:true});
  run.append({event:'process.start',level:'INFO',message:'启动 Nexus',attributes:{pid:child.pid,runId:run.state.runId}});
  child.on('error',err=>run.append({level:'FATAL',event:'process.error',message:err.message}));
  if (process.env.NEXUS_HANDOVER === '1' && process.send) {
    child.on('message',message=>{
      if (message !== 'bridge-ready') return;
      process.once('disconnect',()=>{ if (child.connected) child.send('bridge-resume'); });
      process.send('bridge-ready');
    });
  }
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT',interrupt);
  process.on('SIGTERM',terminate);
  await closed;
  process.off('SIGINT',interrupt);
  process.off('SIGTERM',terminate);
  await store.close();
  return child.exitCode ?? 1;
}
