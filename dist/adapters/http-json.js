import { humanizeNetworkError, describeHttpError } from '../errors.js';
import { limitAgentResponse, setAgentAuth } from './agent-http.js';
import { agentDone, isNdjson, streamNdjson } from './protocol.js';
export const httpJsonAdapter = {
    async *stream(messages, config) {
        const url = config.baseUrl;
        if (!url) {
            yield { type: 'error', message: 'No endpoint URL configured' };
            return;
        }
        const headers = { 'Content-Type': 'application/json' };
        setAgentAuth(headers, config, 'Authorization');
        let response;
        try {
            response = await fetch(url, {
                method: 'POST',
                ...(config.agent ? { redirect: 'error' } : {}),
                signal: config.signal,
                headers,
                body: JSON.stringify({ messages, model: config.model }),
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
            yield { type: 'error', message: describeHttpError(response.status, text) };
            return;
        }
        const contentType = response.headers.get('content-type') ?? '';
        // An agent endpoint streams its trajectory as NDJSON; a plain model endpoint
        // uses SSE or one-shot JSON, both unchanged below.
        if (isNdjson(contentType) && response.body) {
            yield* streamNdjson(response.body, {
                model: config.agent ? undefined : config.model,
                pricingOverrides: config.agent?.pricingOverrides,
                payloadCapBytes: config.agent?.payloadCapBytes,
            });
            return;
        }
        if (contentType.includes('text/event-stream') && response.body) {
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            try {
                streamLoop: while (true) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    buffer += decoder.decode(value, { stream: true });
                    const lines = buffer.split('\n');
                    buffer = lines.pop() ?? '';
                    for (const line of lines) {
                        if (!line.startsWith('data:'))
                            continue;
                        const data = line.slice(5).trim();
                        if (data === '[DONE]')
                            break streamLoop;
                        try {
                            const json = JSON.parse(data);
                            const text = json.text ?? json.delta ?? json.choices?.[0]?.delta?.content ?? '';
                            if (text)
                                yield { type: 'token', text };
                        }
                        catch { /* skip malformed lines */ }
                    }
                }
            }
            finally {
                void reader.cancel().catch(() => { });
                reader.releaseLock();
            }
        }
        else {
            const json = await response.json();
            const text = json.text ?? json.content ?? json.response ?? json.choices?.[0]?.message?.content ?? '';
            if (text)
                yield { type: 'token', text };
        }
        yield config.agent ? agentDone() : { type: 'done', usage: { inputTokens: 0, outputTokens: 0 } };
    },
};
