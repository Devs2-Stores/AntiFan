import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  answerLeaderNeedsYou,
  countLeaderNeedsYou,
  extractOptionsFromNote,
  listLeaderNeedsYou,
} from '../../src/main/leader/leader-needs-you';

function makeTempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-needs-you-'));
}

test('returns empty list when leader directory does not exist', () => {
  const root = makeTempWorkspace();
  try {
    const res = listLeaderNeedsYou({
      leaderDirs: [path.join(root, 'missing-leader')],
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.items, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('badge counts unanswered files across jobs without returning questions or images, including after a replaced answer', (t) => {
  const root = makeTempWorkspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = path.join(root, 'one', 'questions');
  const second = path.join(root, 'two', 'questions');
  for (const dir of [first, second]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'q-1.json'), '{"text":"Giữ ảnh?","images":["preview.png"]}');
    fs.writeFileSync(path.join(path.dirname(dir), 'preview.png'), 'photo');
  }
  const opts = { leaderDirs: [root, path.dirname(first)] };
  const answer = path.join(first, 'q-1.answer.json');
  fs.writeFileSync(answer, '{"id":"q-2","text":"OK"}');
  fs.writeFileSync(path.join(first, 'q-2.json'), '{"text":" "}');
  fs.writeFileSync(path.join(second, 'q-3.json'), '{');
  assert.deepEqual(countLeaderNeedsYou(opts), { ok: true, count: 2 });
  fs.writeFileSync(`${answer}.tmp`, '{"id":"q-1","text":"OK"}');
  fs.renameSync(`${answer}.tmp`, answer);
  assert.deepEqual(countLeaderNeedsYou(opts), { ok: true, count: 1 });
  fs.writeFileSync(path.join(second, 'q-3.json'), '{"text":"Thêm?"}');
  assert.deepEqual(countLeaderNeedsYou(opts), { ok: true, count: 2 });
  assert.equal(listLeaderNeedsYou(opts).items.find((item) => item.id === 'q-1')?.images.length, 1);
  fs.unlinkSync(answer);
  assert.equal(countLeaderNeedsYou(opts).count, 3);
});

test('lists pending ask-leader questions, skips answered ones, and writes atomic answer file matching ask-leader.mjs contract', () => {
  const root = makeTempWorkspace();
  try {
    const leaderDir = path.join(root, 'leader');
    const jobDir = path.join(leaderDir, '261211-job-alpha');
    const qDir = path.join(jobDir, 'questions');
    fs.mkdirSync(qDir, { recursive: true });

    fs.writeFileSync(
      path.join(jobDir, 'job.json'),
      JSON.stringify({ schema: 'leader-job/1', job: '261211-job-alpha', title: 'QA Storefront' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(qDir, 'q-1.json'),
      JSON.stringify({
        id: 'q-1',
        round: 2,
        worker: 'terminal-77',
        text: 'Duyệt push theme lên bản nháp không?',
        options: ['Duyệt (recommended)', 'Hoãn lại'],
        askedAt: 1793000001000,
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(qDir, 'q-2.json'),
      JSON.stringify({
        id: 'q-2',
        round: 1,
        worker: 'terminal-77',
        text: 'Câu hỏi đã trả lời',
        askedAt: 1793000000000,
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(qDir, 'q-2.answer.json'),
      JSON.stringify({
        id: 'q-2',
        text: 'OK',
        answeredBy: 'leader',
        answeredAt: 1793000000500,
      }),
      'utf8',
    );

    const listed = listLeaderNeedsYou({
      leaderDirs: [leaderDir],
    });
    assert.equal(listed.ok, true);
    assert.equal(listed.items.length, 1);
    const item = listed.items[0]!;
    assert.equal(item.id, 'q-1');
    assert.equal(item.source, 'leader-question');
    assert.equal(item.jobId, '261211-job-alpha');
    assert.equal(item.worker, 'terminal-77');
    assert.equal(item.round, 2);
    assert.equal(item.options.length, 2);
    assert.equal(item.options[0]!.recommended, true);
    assert.equal(item.recommendedOption, 'Duyệt (recommended)');

    const answered = answerLeaderNeedsYou(
      {
        id: 'q-1',
        source: 'leader-question',
        jobId: '261211-job-alpha',
        answer: 'Duyệt (recommended)',
      },
      {
        leaderDirs: [leaderDir],
        now: () => 1793000009000,
      },
    );
    assert.equal(answered.ok, true);
    assert.equal(answered.delivered, true);

    const written = JSON.parse(fs.readFileSync(path.join(qDir, 'q-1.answer.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(written.id, 'q-1');
    assert.equal(written.text, 'Duyệt (recommended)');
    assert.equal(written.choice, 'Duyệt (recommended)');
    assert.equal(written.answeredBy, 'owner');
    assert.equal(written.answeredAt, 1793000009000);

    // Second answer must be refused (never overwrite first answer)
    const duplicate = answerLeaderNeedsYou(
      {
        id: 'q-1',
        source: 'leader-question',
        jobId: '261211-job-alpha',
        answer: 'Hoãn lại',
      },
      { leaderDirs: [leaderDir] },
    );
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.delivered, false);

    // Now pending list is empty
    const afterList = listLeaderNeedsYou({
      leaderDirs: [leaderDir],
    });
    assert.equal(afterList.items.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loads safe inline images (<2MB), skips oversized images, and extracts trailing options cleanly', () => {
  const root = makeTempWorkspace();
  try {
    const leaderDir = path.join(root, 'leader');
    const qDir = path.join(leaderDir, 'job-visual', 'questions');
    fs.mkdirSync(qDir, { recursive: true });

    // 1x1 valid PNG (< 2 MB)
    const tinyPngPath = path.join(root, 'preview.png');
    const tinyPngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    fs.writeFileSync(tinyPngPath, tinyPngBytes);

    // Oversized image (>= 2 MB) must be skipped
    const hugePngPath = path.join(root, 'huge.png');
    fs.writeFileSync(hugePngPath, Buffer.alloc(2 * 1024 * 1024 + 16, 1));

    fs.writeFileSync(
      path.join(qDir, 'q-3.json'),
      JSON.stringify({
        id: 'q-3',
        text: `Xem ảnh: ${tinyPngPath}\nẢnh quá nặng: ${hugePngPath}\n\nAnh chọn hướng nào?\n- Giữ bố cục mới (khuyến nghị)\n- Hoàn tác`,
        askedAt: 1793000005000,
      }),
      'utf8',
    );

    const listed = listLeaderNeedsYou({ leaderDirs: [leaderDir] });
    assert.equal(listed.ok, true);
    assert.equal(listed.items.length, 1);

    const item = listed.items[0]!;
    assert.equal(item.id, 'q-3');
    assert.equal(item.source, 'leader-question');
    assert.equal(item.options.length, 2);
    assert.equal(item.options[0]!.label, 'Giữ bố cục mới');
    assert.equal(item.options[0]!.recommended, true);
    assert.equal(item.recommendedOption, 'Giữ bố cục mới');
    assert.equal(item.images.length, 1);
    assert.equal(item.images[0]!.name, 'preview.png');
    assert.equal(item.images[0]!.mimeType, 'image/png');
    assert.ok(item.images[0]!.dataUrl.startsWith('data:image/png;base64,'));

    const parsed = extractOptionsFromNote('Không có lựa chọn chỉ là mô tả bình thường.');
    assert.deepEqual(parsed.options, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
