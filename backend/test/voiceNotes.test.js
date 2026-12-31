// A voice note that could not be transcribed: what the citizen is told depends
// on whether the recording was unclear or the speech engine is down.
jest.mock('axios');
jest.mock('../db', () => ({ query: jest.fn() }));
jest.mock('fs', () => ({ ...jest.requireActual('fs'), writeFileSync: jest.fn(), mkdirSync: jest.fn() }));

const axios = require('axios');
const logger = require('../services/logger');
const aiService = require('../services/aiService');
const WhatsAppHandler = require('../services/whatsappHandler');

const engine = (answer) => axios.post.mockImplementation(async (url) => {
    if (url.endsWith('/check-duration')) return { data: { duration: 5 } };
    return answer();
});
const down = () => {
    throw Object.assign(new Error('Request failed'), { response: { data: { detail: 'Speech-to-text model is not loaded.' } } });
};

beforeEach(() => {
    axios.post.mockReset();
    for (const name of ['log', 'logError', 'logObject']) jest.spyOn(logger, name).mockImplementation(() => {});
});

test('a failed request is marked as failed, an empty transcript is not', async () => {
    engine(down);
    expect(await aiService.transcribeAudio(Buffer.from('x'), 'a.ogg', 'audio/ogg')).toMatchObject({ text: '', failed: true });
    engine(() => ({ data: { text: '', confidence: null } }));
    expect((await aiService.transcribeAudio(Buffer.from('x'), 'a.ogg', 'audio/ogg')).failed).toBeUndefined();
});

describe('what the citizen is told', () => {
    async function send() {
        const sent = [];
        const handler = Object.create((WhatsAppHandler.WhatsAppHandler || WhatsAppHandler).prototype);
        Object.assign(handler, {
            transcribingNumbers: new Set(),
            sendMessage: async (_, text) => { sent.push(text); },
            whatsAppService: { downloadMedia: async () => ({ buffer: Buffer.from('x'), mimeType: 'audio/ogg' }) },
            helpers: { extensionForMime: () => 'ogg' },
            fixamDb: {
                getConversationState: async () => ({ current_step: 'awaiting_report_description', data: {} }),
                updateConversationState: jest.fn(),
            },
        });
        await handler.handleVoiceMessage('23200000000', { audio: { id: '1' } });
        return { last: sent[sent.length - 1], step: handler.fixamDb.updateConversationState.mock.calls[0][1].current_step };
    }

    test('engine down: does not blame the recording', async () => {
        engine(down);
        const { last, step } = await send();
        expect(last).toMatch(/cannot turn voice notes into text right now/);
        expect(last).not.toMatch(/could not make out|quieter/);
        expect(step).toBe('awaiting_transcription_retry');
    });

    test('unclear recording: suggests somewhere quieter', async () => {
        engine(() => ({ data: { text: 'uh', confidence: 0.1 } }));
        const { last } = await send();
        expect(last).toMatch(/could not make out[\s\S]*quieter/);
    });

    test('clear recording: asks to confirm the text', async () => {
        engine(() => ({ data: { text: 'There is a big pothole', confidence: 0.8 } }));
        const { last, step } = await send();
        expect(last).toMatch(/There is a big pothole/);
        expect(step).toBe('awaiting_transcription_review');
    });
});
