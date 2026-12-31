const axios = require('axios');
const logger = require('./logger');
const db = require('../db');
const TaskQueue = require('../utils/taskQueue');
const FormData = require('form-data');
require('../loadEnv');

// Configuration
const LOCAL_AI_URL = process.env.AI_SERVICE_URL || 'http://localhost:8000';
const AI_TIMEOUT = 60000; // 60 seconds

// Queue for heavy AI tasks (transcription, image analysis) - Max 1 at a time to prevent CPU choking
const heavyTaskQueue = new TaskQueue(1);

// Queue for light AI tasks (text analysis) - Max 3 at a time
const lightTaskQueue = new TaskQueue(3);

/**
 * Analyze text using Qwen AI to categorize, summarize, and determine urgency.
 * Uses Light Queue.
 */
async function analyzeIssue(text) {
    return lightTaskQueue.add(async () => {
        logger.log('ai_debug', `Analyzing issue with Qwen AI. Text length: ${text.length}`);
        
        try {
            let categoriesList;
            try {
                const result = await db.query('SELECT name FROM categories');
                categoriesList = result.rows.map(row => row.name).join(', ');
            } catch (err) {
                categoriesList = "Uncategorized";
            }

            const response = await axios.post(`${LOCAL_AI_URL}/analyze-issue`, {
                description: text,
                categories: categoriesList
            }, {
                headers: { 'Content-Type': 'application/json' },
                timeout: AI_TIMEOUT
            });

            const { summary, category, urgency } = response.data;
            return {
                category: category || "Uncategorized",
                summary: summary || text.substring(0, 100) + (text.length > 100 ? "..." : ""),
                urgency: urgency || "medium"
            };
        } catch (error) {
            logger.logError('ai_debug', 'Qwen AI Error', error);
            // Graceful fallback
            return {
                category: "Uncategorized",
                summary: text.substring(0, 100) + (text.length > 100 ? "..." : ""),
                urgency: "medium"
            };
        }
    });
}

/**
 * Analyze text using Python AI Service (Embeddings) to determine intent.
 * Uses Light Queue.
 */
async function analyzeIntent(text) {
    return lightTaskQueue.add(async () => {
        try {
            const response = await axios.post(`${LOCAL_AI_URL}/analyze-intent`, { text }, {
                headers: { 'Content-Type': 'application/json' },
                timeout: 5000 // Fast timeout for intent
            });
            return response.data;
        } catch (error) {
            logger.logError('ai_debug', 'AI Intent Error', error);
            return { intent: "unknown", entities: {} };
        }
    });
}

/**
 * Check Media Duration.
 * Uses Light Queue.
 */
async function checkDuration(buffer, filename, contentType) {
    return lightTaskQueue.add(async () => {
        try {
            const formData = new FormData();
            formData.append('file', buffer, { filename, contentType });
            
            const response = await axios.post(`${LOCAL_AI_URL}/check-duration`, formData, {
                headers: { ...formData.getHeaders() },
                maxContentLength: Infinity,
                maxBodyLength: Infinity,
                timeout: 10000
            });
            return response.data.duration;
        } catch (error) {
            logger.logError('ai_debug', 'Duration check failed', error);
            return 0; // Fail open
        }
    });
}

/**
 * Classify Image (Safety Check).
 * Uses Heavy Queue.
 */
async function classifyImage(buffer, contentType) {
    return heavyTaskQueue.add(async () => {
        try {
            const formData = new FormData();
            formData.append('image', buffer, { filename: 'image.jpg', contentType });
            
            const response = await axios.post(`${LOCAL_AI_URL}/classify-image`, formData, {
                headers: { ...formData.getHeaders() },
                maxContentLength: Infinity,
                maxBodyLength: Infinity,
                timeout: AI_TIMEOUT
            });
            return response.data;
        } catch (error) {
            logger.logError('ai_debug', 'Image classification failed', error);
            return null; // Fail open
        }
    });
}

/**
 * Child-safeguarding check on a photo.
 * Uses Heavy Queue.
 *
 * Returns null when the check could not be run (service down, model not
 * loaded). Callers must treat null as "unknown", never as "cleared" -- unlike
 * the other checks here, failing open on this one means storing an image of a
 * child, so the decision belongs to the caller.
 */
async function detectMinor(buffer, contentType) {
    return heavyTaskQueue.add(async () => {
        try {
            const formData = new FormData();
            formData.append('image', buffer, { filename: 'image.jpg', contentType });

            const response = await axios.post(`${LOCAL_AI_URL}/detect-minor`, formData, {
                headers: { ...formData.getHeaders() },
                maxContentLength: Infinity,
                maxBodyLength: Infinity,
                timeout: AI_TIMEOUT
            });
            return response.data;
        } catch (error) {
            logger.logError('ai_debug', 'Minor detection failed', error);
            return null;
        }
    });
}

/**
 * Transcribe Audio (Parakeet ASR in the local AI service).
 * Uses Heavy Queue.
 */
async function transcribeAudio(buffer, filename, contentType) {
    return heavyTaskQueue.add(async () => {
        try {
            const formData = new FormData();
            formData.append('file', buffer, { filename, contentType });
            
            const response = await axios.post(`${LOCAL_AI_URL}/transcribe`, formData, {
                headers: { ...formData.getHeaders() },
                maxContentLength: Infinity,
                maxBodyLength: Infinity,
                timeout: AI_TIMEOUT * 2 // Transcription is the slowest call we make
            });
            // Confidence travels with the text: a caller that stores one
            // without the other cannot tell a trustworthy transcript from a
            // fluent-sounding guess.
            return {
                text: response.data.text || '',
                confidence: response.data.confidence ?? null,
            };
        } catch (error) {
            logger.logError('ai_debug', 'Transcription failed', error);
            // `failed` sets "the engine is down" apart from "nothing was
            // understood": asking someone to record again only helps the second.
            return { text: '', confidence: null, failed: true };
        }
    });
}

/**
 * Decide who a piece of feedback belongs to.
 *
 * Returns the suggested destination, or null when the AI service cannot be
 * reached. Null is deliberate: feedback that could not be classified stays
 * unclassified and waits for an admin, rather than defaulting into a queue
 * where it would look triaged when nobody has looked at it.
 */
async function analyzeFeedback(text) {
    return lightTaskQueue.add(async () => {
        try {
            const response = await axios.post(`${LOCAL_AI_URL}/analyze-feedback`, { text }, {
                headers: { 'Content-Type': 'application/json' },
                timeout: 5000
            });
            return response.data;
        } catch (error) {
            logger.logError('ai_debug', 'AI Feedback Routing Error', error);
            return null;
        }
    });
}

/**
 * How similar is a new report to each candidate text?
 *
 * Used by duplicate detection to keep only the nearby issues that are actually
 * about the same thing. Returns an array of scores aligned with `candidates`,
 * or null when the AI service could not be reached -- null, not [], so the
 * caller can tell "no answer" from "nothing is similar" and fall back.
 */
async function findSimilar(text, candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) return [];
    return lightTaskQueue.add(async () => {
        try {
            const response = await axios.post(`${LOCAL_AI_URL}/duplicate-check`, {
                text,
                candidates
            }, {
                headers: { 'Content-Type': 'application/json' },
                timeout: 10000
            });
            return response.data.scores || null;
        } catch (error) {
            logger.logError('ai_debug', 'Duplicate similarity check failed', error);
            return null;
        }
    });
}

module.exports = {
    analyzeIssue,
    analyzeIntent,
    analyzeFeedback,
    checkDuration,
    classifyImage,
    detectMinor,
    transcribeAudio,
    findSimilar
};

