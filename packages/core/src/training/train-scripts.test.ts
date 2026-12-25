/** What the training scripts do with config.json, with stand-ins for the machine-learning libraries. */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRIPTS = join(import.meta.dirname, '../../../../scripts');

/** Every library is a class whose instances are again such; what trains is written down. */
const RUNNER = `
import json, pathlib, sys, types
from unittest.mock import MagicMock
script, folder = sys.argv[1:]
seen = {}

class Arguments:
    def __init__(self, **settings):
        seen["arguments"] = settings

class Trainer(MagicMock):
    def train(self, **options):
        seen["train"] = options

for name in ["unsloth", "datasets", "trl", "transformers", "peft"]:
    sys.modules[name] = MagicMock()
unsloth = sys.modules["unsloth"].FastLanguageModel
unsloth.from_pretrained = lambda **settings: (MagicMock(), MagicMock())
sys.modules["datasets"].Dataset.from_list = lambda records: records
sys.modules["transformers"].TrainingArguments = Arguments
for name in ["SFTTrainer", "DPOTrainer", "RewardTrainer"]:
    setattr(sys.modules["trl"], name, Trainer)

source = pathlib.Path(script).read_text().replace("/workspace", folder)
exec(compile(source, script, "exec"), {"__name__": "__main__"})
json.dump(seen, open(folder + "/seen.json", "w"), default=str)
`;

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'sy-train-'));
  writeFileSync(join(dir, 'runner.py'), RUNNER);
  writeFileSync(join(dir, 'train.jsonl'), '{"instruction":"a","output":"b"}\n');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function train(script: string, config: object) {
  const settings = { dataset_path: join(dir, 'train.jsonl'), output_dir: join(dir, 'adapter') };
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...settings, ...config }));
  execFileSync('python3', [join(dir, 'runner.py'), join(SCRIPTS, script), dir]);
  return JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8'));
}

describe.each(['train.py', 'train_dpo.py', 'train_reward.py'])('%s', (script) => {
  it('uses the settings of the job', () => {
    expect(
      train(script, {
        learning_rate: 0.001,
        warmup_steps: 7,
        checkpoint_steps: 50,
        resume_from_checkpoint: '/inputs/checkpoint/checkpoint-50',
      })
    ).toMatchObject({
      arguments: { learning_rate: 0.001, warmup_steps: 7, save_steps: 50 },
      train: { resume_from_checkpoint: '/inputs/checkpoint/checkpoint-50' },
    });
  });

  it('begins anew without a checkpoint', () => {
    expect(train(script, {}).train).toEqual({ resume_from_checkpoint: null });
  });
});

describe('train.py', () => {
  it('saves checkpoints only for a job that wants them', () => {
    expect(train('train.py', {}).arguments).toMatchObject({
      learning_rate: 0.0002,
      warmup_steps: 10,
      save_strategy: 'no',
    });
    expect(train('train.py', { checkpoint_steps: 50 }).arguments.save_strategy).toBe('steps');
  });
});
