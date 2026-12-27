import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { advanceTask } from './advance.js';
import { amendTask } from './amend.js';
import { checkTask } from './check.js';
import { closeTask } from './close.js';
import { initTask } from './init.js';
import { reviewTask } from './review.js';
import { initRunner } from './runner.js';
import { taskStatus } from './status.js';
import { syncTask } from './sync.js';

const usage = `Usage:
  kepler-loop lite init --file task.json
  kepler-loop lite status TASK_ID
  kepler-loop lite check TASK_ID [--only NAME] [--final]
  kepler-loop lite review TASK_ID --file review.json [--final]
  kepler-loop lite advance TASK_ID [--approval TEXT]
  kepler-loop lite amend TASK_ID --file task.json --reason TEXT
  kepler-loop lite sync TASK_ID --base COMMIT
  kepler-loop lite close TASK_ID --result accepted|rejected [--reason TEXT]
  kepler-loop lite runner-init --path PATH [--copy PATH]... [--library-from PATH]`;

/** Arguments after "lite", or undefined when another command was asked for. */
export function liteArguments(argv: string[]) {
  let index = 0;
  let controllerRoot: string | undefined;
  while (argv[index]?.startsWith('--controller-root')) {
    if (argv[index].startsWith('--controller-root=')) controllerRoot = argv[index++].slice('--controller-root='.length);
    else if (argv[index] === '--controller-root') { controllerRoot = argv[index + 1]; index += 2; }
    else return;
  }
  return argv[index] === 'lite' ? { controllerRoot, args: argv.slice(index + 1) } : undefined;
}

/** Long lists stay in result.json, so an agent can read the outcome without filling its context. */
const shorten = (key: string, value: unknown) => key !== 'criteria' && Array.isArray(value) && value.length > 20 && value.every(item => typeof item === 'string')
  ? [...value.slice(0, 20), `... and ${value.length - 20} more`] : value;

export async function runLite(input: NonNullable<ReturnType<typeof liteArguments>>) {
  const { positionals: [command, taskId, extra], values } = parseArgs({
    args: input.args, allowPositionals: true, options: {
      'controller-root': { type: 'string' }, file: { type: 'string' }, only: { type: 'string' }, final: { type: 'boolean' },
      path: { type: 'string' }, copy: { type: 'string', multiple: true }, 'library-from': { type: 'string' },
      approval: { type: 'string' }, reason: { type: 'string' }, base: { type: 'string' }, result: { type: 'string' }, help: { type: 'boolean' },
    },
  });
  const root = resolve(values['controller-root'] ?? input.controllerRoot ?? process.cwd());
  const cwd = process.cwd();
  const print = (value: unknown) => console.log(JSON.stringify(value, shorten, 2));
  if (values.help || !command) return console.log(usage);
  if (extra !== undefined) throw new Error(usage);
  if (command === 'init' && values.file && !taskId) return print(await initTask(root, cwd, values.file));
  if (command === 'runner-init' && values.path && !taskId) {
    return print(await initRunner(root, cwd, { path: values.path, copy: values.copy ?? [], libraryFrom: values['library-from'] }));
  }
  if (command === 'status' && taskId) return print(taskStatus(root, taskId));
  if (command === 'check' && taskId) {
    const result = await checkTask(root, cwd, taskId, { only: values.only, final: values.final });
    if (result.status === 'FAIL') process.exitCode = 2;
    return print(result);
  }
  if (command === 'review' && taskId && values.file) return print(await reviewTask(root, cwd, taskId, values.file, values.final ?? false));
  if (command === 'advance' && taskId) return print(await advanceTask(root, cwd, taskId, values.approval));
  if (command === 'amend' && taskId && values.file) return print(await amendTask(root, cwd, taskId, values.file, values.reason ?? ''));
  if (command === 'sync' && taskId && values.base) return print(await syncTask(root, cwd, taskId, values.base));
  if (command === 'close' && taskId && values.result) return print(await closeTask(root, cwd, taskId, values.result, values.reason));
  throw new Error(usage);
}
