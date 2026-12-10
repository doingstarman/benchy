import { humanizeNetworkError, describeHttpError } from '../errors.js';
import { limitAgentResponse, setAgentAuth } from './agent-http.js';
import { agentDone, isNdjson, streamNdjson } from './protocol.js';
export const webhookAdapter = {
    async *stream(messages, config) {
        const url = config.baseUrl;
        if (!url) {
            yield { type: 'error', message: 'No webhook URL configured' };
            return;
        }
        const headers = { 'Content-Type': 'application/json' };
        setAgentAuth(headers, config, 'X-Webhook-Secret');
        let response;
        try {
            response = await fetch(url, {
                method: 'POST',
                ...(config.agent ? { redirect: 'error' } : {}),
                signal: config.signal,
                headers,
                body: JSON.stringify({ model: config.model, messages, timestamp: Date.now() }),
            });
        }
        catch (err) {
            yield { type: 'error', message: humanizeNetworkError(err, url) };
            return;
        }
        response = limitAgentResponse(response, config);
        if (!response.ok) {
            const text = config.agent ? response.statusText : await response.text().catch(() => response.statusText);
            if (config.agent)
                void response.body?.cancel().catch(() => { });
            yield { type: 'error', message: `Webhook: ${describeHttpError(response.status, text)}` };
            return;
        }
        const contentType = response.headers.get('content-type') ?? '';
        // An agent webhook may stream its trajectory as NDJSON; a plain webhook still
        // returns one-shot JSON/text, handled below.
        if (isNdjson(contentType) && response.body) {
            yield* streamNdjson(response.body, {
                model: config.agent ? undefined : config.model,
                pricingOverrides: config.agent?.pricingOverrides,
                payloadCapBytes: config.agent?.payloadCapBytes,
            });
            return;
        }
        let text;
        if (contentType.includes('application/json')) {
            const json = await response.json();
            text = json.text ?? json.content ?? json.response ?? json.choices?.[0]?.message?.content ?? JSON.stringify(json);
        }
        else {
            text = await response.text();
        }
        if (text)
            yield { type: 'token', text };
        yield config.agent ? agentDone() : { type: 'done', usage: { inputTokens: 0, outputTokens: 0 } };
    },
};
