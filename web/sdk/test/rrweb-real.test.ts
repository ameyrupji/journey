// Uses the real rrweb (no mock) to check the privacy defaults actually mask what they claim to.
import { describe, expect, it } from 'vitest';
import { record } from 'rrweb';
import { buildRecordOptions } from '../src/recorder';

describe('real rrweb recording with Journey defaults', () => {
  it('does not leak text or input values into the snapshot', async () => {
    document.body.innerHTML = `
      <main><h1>Patient Jane Doe</h1>
      <p>Diagnosis: very sensitive</p>
      <input id="ssn" type="text" value="123-45-6789" />
      <textarea id="notes">private note</textarea></main>`;
    const events: unknown[] = [];
    const stop = record(buildRecordOptions({ maskAllInputs: true, maskTextSelector: '*' }, (e) => events.push(e)) as never);
    await new Promise((r) => setTimeout(r, 50));
    stop?.();
    expect(events.length).toBeGreaterThan(1);
    const dump = JSON.stringify(events);
    for (const secret of ['Jane Doe', 'very sensitive', '123-45-6789', 'private note']) {
      expect(dump).not.toContain(secret);
    }
  });

  it('control: with masking off the same page does leak (proves the test can fail)', async () => {
    document.body.innerHTML = `<main><p>Diagnosis: very sensitive</p></main>`;
    const events: unknown[] = [];
    const stop = record({ emit: (e: unknown) => events.push(e) } as never);
    await new Promise((r) => setTimeout(r, 50));
    stop?.();
    expect(JSON.stringify(events)).toContain('very sensitive');
  });
});
