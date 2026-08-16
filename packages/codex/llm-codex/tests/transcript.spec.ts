import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { serializeCodexTranscript } from '../src/index.ts'

describe('serializeCodexTranscript()', () => {
  it('preserves ordered cross-provider conversation text', () => {
    const transcript = serializeCodexTranscript([
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] }),
      createAssistantMessage({
        source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
        content: [{ type: 'text', text: 'second' }],
      }),
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'third' }] }),
    ])

    expect(transcript).toContain('### user\nfirst')
    expect(transcript).toContain('### assistant (deepseek-official/deepseek-v4-flash)\nsecond')
    expect(transcript.indexOf('first')).toBeLessThan(transcript.indexOf('second'))
    expect(transcript.indexOf('second')).toBeLessThan(transcript.indexOf('third'))
  })

  it('rejects image input before starting Codex', () => {
    expect(() => serializeCodexTranscript([
      createUserMessage({
        source: { kind: 'user' },
        content: [{
          type: 'image',
          attachment: { attachmentId: 'sha256:test' as never, mediaType: 'image/png', bytes: 1, width: 1, height: 1 },
        }],
      }),
    ])).toThrow(/text conversations only/)
  })
})
