import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Polling, type PollingOptions } from '../src/utils/polling';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function setUp(options: Partial<PollingOptions<number>> = {}) {
  const questions: PromiseWithResolvers<number>[] = [];
  const answers: number[] = [];
  const failures: string[] = [];
  const polling = new Polling<number>({
    ask: () => {
      questions.push(Promise.withResolvers<number>());
      return questions.at(-1)!.promise;
    },
    onAnswer: (answer) => {
      answers.push(answer);
    },
    onFailure: ({ message }) => {
      failures.push(message);
      return 'slower';
    },
    intervalMs: 1000,
    maxIntervalMs: 3000,
    ...options,
  });
  const settle = async (action: (question: PromiseWithResolvers<number>) => void) => {
    action(questions.at(-1)!);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { polling, questions, answers, failures, settle };
}

describe('Polling', () => {
  it('asks at once and then after a pause, but never while a question is open', async () => {
    const { polling, questions, answers, settle } = setUp();
    polling.setActive(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(questions).toHaveLength(1);
    await settle(({ resolve }) => resolve(1));
    await vi.advanceTimersByTimeAsync(999);
    expect(questions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(questions).toHaveLength(2);
    expect(answers).toEqual([1]);
  });

  it('rests while nobody looks, and goes on at once afterwards', async () => {
    const { polling, questions, settle } = setUp();
    await vi.advanceTimersByTimeAsync(5000);
    expect(questions).toHaveLength(0);
    polling.setActive(true);
    await settle(({ resolve }) => resolve(1));
    polling.setActive(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(questions).toHaveLength(1);
    polling.setActive(true);
    expect(questions).toHaveLength(2);
  });

  it('does not ask earlier only because somebody looks again', async () => {
    const { polling, questions, settle } = setUp();
    polling.setActive(true);
    await settle(({ resolve }) => resolve(1));
    polling.setActive(false);
    polling.setActive(true);
    expect(questions).toHaveLength(1);
  });

  it('asks more slowly after failures until an answer comes', async () => {
    const { polling, questions, failures, settle } = setUp();
    polling.setActive(true);
    for (const pause of [2000, 3000, 3000]) {
      const count = questions.length;
      await settle(({ reject }) => reject(new Error('weg')));
      await vi.advanceTimersByTimeAsync(pause - 1);
      expect(questions).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(questions).toHaveLength(count + 1);
    }
    await settle(({ resolve }) => resolve(1));
    await vi.advanceTimersByTimeAsync(1000);
    expect(questions).toHaveLength(5);
    expect(failures).toEqual(['weg', 'weg', 'weg']);
  });

  it('gives up if it is told to, until somebody wants to know', async () => {
    const { polling, questions, settle } = setUp({ onFailure: () => 'stop' });
    polling.setActive(true);
    await settle(({ reject }) => reject(new Error('nein')));
    await vi.advanceTimersByTimeAsync(60_000);
    polling.setActive(false);
    polling.setActive(true);
    expect(questions).toHaveLength(1);
    polling.refresh();
    expect(questions).toHaveLength(2);
  });

  it('stops after an answer that will not change', async () => {
    const { polling, questions, settle } = setUp({ onAnswer: () => 'stop' });
    polling.setActive(true);
    await settle(({ resolve }) => resolve(1));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(questions).toHaveLength(1);
    polling.refresh();
    expect(questions).toHaveLength(2);
  });

  it('asks again right after an open question, whose answer may be outdated', async () => {
    const { polling, questions, settle } = setUp();
    polling.setActive(true);
    polling.refresh();
    polling.refresh();
    expect(questions).toHaveLength(1);
    await settle(({ resolve }) => resolve(1));
    expect(questions).toHaveLength(2);
    await settle(({ resolve }) => resolve(2));
    expect(questions).toHaveLength(2);
  });

  it('reports nothing after its end', async () => {
    const { polling, questions, answers, failures, settle } = setUp();
    polling.setActive(true);
    polling.stop();
    await settle(({ resolve }) => resolve(1));
    polling.refresh();
    polling.setActive(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([questions.length, answers, failures]).toEqual([1, [], []]);
  });
});
