import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { forMeta, sdpOrderProblem } from '../../src/core/telephony/whatsapp/meta-sdp';
import { WhatsAppPeer } from '../../src/core/telephony/whatsapp/peer';

describe('Meta SDP normalization', () => {
  it('keeps OPUS and telephone-event, applies offer/answer setup and canonical CRLF', async () => {
    const offer = await readFile('tests/fixtures/meta/calls-sdp-offer.txt', 'utf8');
    const normalizedOffer = forMeta(offer, 'offer');
    const normalizedAnswer = forMeta(
      offer.replaceAll('a=setup:actpass', 'a=setup:active'),
      'answer',
    );
    expect(normalizedOffer).toContain('m=audio 3480 UDP/TLS/RTP/SAVPF 111 126');
    expect(normalizedOffer).toContain('a=rtpmap:111 opus/48000/2');
    expect(normalizedOffer).toContain('a=rtpmap:126 telephone-event/8000');
    expect(normalizedOffer).toContain('a=setup:actpass');
    expect(normalizedAnswer).toContain('a=setup:active');
    expect(normalizedOffer).toContain('a=rtcp-mux');
    expect(normalizedOffer).toContain('a=fingerprint:sha-256');
    expect(normalizedOffer.endsWith('\r\n')).toBe(true);
    expect(forMeta(normalizedOffer, 'offer')).toBe(normalizedOffer);
  });

  it('rewrites private host candidates to configured public address and filters extmaps/codecs', async () => {
    const offer = await readFile('tests/fixtures/meta/calls-sdp-offer.txt', 'utf8');
    const input = offer
      .replace('203.0.113.10 3480 typ host', '192.168.1.10 3480 typ host')
      .replace(
        'a=ice-ufrag:testufrag',
        'a=ice-ufrag:testufrag\na=candidate:2 1 udp 2122260222 fd00::2 3481 typ host\na=candidate:3 1 udp 2122260221 abcdef.local 3482 typ host',
      )
      .replace(
        'a=rtpmap:126 telephone-event/8000',
        'a=rtpmap:126 telephone-event/8000\na=rtpmap:0 PCMU/8000',
      )
      .replace('111 126', '111 126 0')
      .replace(
        'a=rtcp-mux',
        'a=extmap:1 urn:ietf:params:rtp-hdrext:sdes:mid\na=extmap:2 urn:ietf:params:rtp-hdrext:ssrc-audio-level\na=rtcp-mux',
      );
    const normalized = forMeta(input, 'offer', { publicIp: '198.51.100.20' });
    expect(normalized).toContain('198.51.100.20 3480 typ host');
    expect(normalized).not.toContain('192.168.1.10');
    expect(normalized).not.toContain('fd00::2');
    expect(normalized).not.toContain('abcdef.local');
    expect(normalized).not.toContain('PCMU');
    expect(normalized).not.toContain('sdes:mid');
    expect(normalized).toContain('ssrc-audio-level');
  });

  it('live 138008: a real werift answer / offer keeps RFC 8866 order (c= before every a=)', async () => {
    const offer = await readFile('tests/fixtures/meta/calls-sdp-offer.txt', 'utf8');
    const answerer = new WhatsAppPeer({ role: 'business' } as never);
    const offerer = new WhatsAppPeer({ role: 'business' } as never);
    try {
      const answer = forMeta(await answerer.answer(offer), 'answer', {
        publicIp: '198.51.100.20',
      });
      const ours = forMeta(await offerer.createOffer(), 'offer');
      for (const sdp of [answer, ours]) {
        expect(sdpOrderProblem(sdp)).toBeNull();
        const media = sdp.split('\r\n');
        const m = media.findIndex((line) => line.startsWith('m=audio'));
        expect(media[m + 1]).toMatch(/^c=IN IP4 /);
        expect(media[m + 2]).toMatch(/^a=setup:(active|actpass)$/);
        expect(sdp).not.toContain('a=ice-options:trickle');
      }
      expect(answer).toContain('a=setup:active');
      expect(answer).toContain('198.51.100.20');
    } finally {
      await answerer.close();
      await offerer.close();
    }
  });

  it('sdpOrderProblem names the line that breaks the order', () => {
    const bad =
      'v=0\r\no=- 1 0 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=setup:active\r\nc=IN IP4 0.0.0.0\r\n';
    expect(sdpOrderProblem(bad)).toBe('c=IN IP4 0.0.0.0');
    expect(
      sdpOrderProblem(
        bad.replace('a=setup:active\r\nc=IN IP4 0.0.0.0', 'c=IN IP4 0.0.0.0\r\na=setup:active'),
      ),
    ).toBeNull();
  });
});
