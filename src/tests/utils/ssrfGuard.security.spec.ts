import { expect } from 'chai';
import sinon from 'sinon';
import dns from 'dns';
import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import http from 'http';
import { AddressInfo } from 'net';
import {
    assertPublicUrl,
    guardedGet,
    guardedPost,
    isForbiddenAddress,
    SsrfError,
} from '../../utils/ssrfGuard';

const refused = async (url: string, options = {}) => {
    try {
        await assertPublicUrl(url, options);
    } catch (e) {
        return e;
    }
    return null;
};

describe('SSRF guard (PDC-002)', () => {
    let lookup: sinon.SinonStub;
    let mock: MockAdapter;

    beforeEach(() => {
        delete process.env.SSRF_ALLOWED_HOSTS;
        lookup = sinon.stub(dns.promises, 'lookup');
        lookup.resolves([{ address: '93.184.216.34', family: 4 }] as any);
        mock = new MockAdapter(axios);
    });

    afterEach(() => {
        mock.restore();
        sinon.restore();
        delete process.env.SSRF_ALLOWED_HOSTS;
    });

    it('flags internal addresses', () => {
        for (const ip of [
            '127.0.0.1',
            '10.1.2.3',
            '172.16.0.1',
            '172.31.255.255',
            '192.168.1.1',
            '169.254.169.254',
            '100.64.0.1',
            '0.0.0.0',
            '::1',
            '::',
            'fe80::1',
            'fd00::1',
            '::ffff:127.0.0.1',
            '::ffff:10.0.0.1',
            '::ffff:a9fe:a9fe',
            '64:ff9b::7f00:1',
        ]) {
            expect(isForbiddenAddress(ip), ip).to.equal(true);
        }
    });

    it('accepts public addresses', () => {
        for (const ip of [
            '93.184.216.34',
            '172.32.0.1',
            '100.128.0.1',
            '2606:4700:4700::1111',
            '::ffff:93.184.216.34',
        ]) {
            expect(isForbiddenAddress(ip), ip).to.equal(false);
        }
    });

    it('refuses loopback, private, metadata and IPv4-mapped literals', async () => {
        for (const url of [
            'http://127.0.0.1:3000/x',
            'http://10.0.0.5/x',
            'http://169.254.169.254/latest/meta-data/',
            'http://[::ffff:127.0.0.1]/x',
            'http://[::1]/x',
            'http://0.0.0.0/x',
            'http://2130706433/x',
            'http://0x7f.1/x',
        ]) {
            expect(await refused(url), url).to.be.instanceOf(SsrfError);
        }
        expect(lookup.called).to.equal(false);
    });

    it('refuses other protocols and embedded credentials', async () => {
        expect(await refused('file:///etc/passwd')).to.be.instanceOf(SsrfError);
        expect(await refused('ftp://example.com/x')).to.be.instanceOf(
            SsrfError
        );
        expect(await refused('https://user:pass@example.com/')).to.be.instanceOf(
            SsrfError
        );
    });

    it('refuses a name resolving to an internal address', async () => {
        lookup.resolves([
            { address: '93.184.216.34', family: 4 },
            { address: '10.0.0.7', family: 4 },
        ] as any);
        expect(await refused('https://rebind.example/x')).to.be.instanceOf(
            SsrfError
        );
    });

    it('refuses a name that does not resolve, unless a proxy resolves it', async () => {
        lookup.rejects(new Error('ENOTFOUND'));
        expect(await refused('https://unknown.example/x')).to.be.instanceOf(
            SsrfError
        );
        expect(
            await refused('https://unknown.example/x', { proxied: true })
        ).to.equal(null);
    });

    it('accepts a public name', async () => {
        expect(await refused('https://consumer.example/consumer/import')).to.equal(
            null
        );
    });

    it('honours the SSRF_ALLOWED_HOSTS allowlist and trusted origins', async () => {
        process.env.SSRF_ALLOWED_HOSTS = 'pdc-internal, 10.20.0.0/16';
        lookup.withArgs('pdc-internal').resolves([
            { address: '172.18.0.4', family: 4 },
        ] as any);
        expect(await refused('http://pdc-internal:3000/')).to.equal(null);
        expect(await refused('http://10.20.3.4/')).to.equal(null);
        expect(await refused('http://10.21.3.4/')).to.be.instanceOf(SsrfError);
        expect(
            await refused('http://localhost:3000/x', {
                trustedOrigins: ['http://localhost:3000/'],
            })
        ).to.equal(null);
    });

    it('checks every redirect hop of a GET', async () => {
        mock.onGet('https://peer.example/a').reply(302, undefined, {
            location: 'http://169.254.169.254/latest/meta-data/',
        });
        mock.onGet('http://169.254.169.254/latest/meta-data/').reply(200, {
            secret: true,
        });
        let error: any;
        try {
            await guardedGet('https://peer.example/a');
        } catch (e) {
            error = e;
        }
        expect(error).to.be.instanceOf(SsrfError);
        expect(mock.history.get.length).to.equal(1);
    });

    it('follows a redirect to a public host', async () => {
        mock.onGet('https://peer.example/a').reply(301, undefined, {
            location: '/b',
        });
        mock.onGet('https://peer.example/b').reply(200, { ok: true });
        const response = await guardedGet('https://peer.example/a');
        expect(response.data).to.deep.equal({ ok: true });
    });

    it('does not follow redirects on POST and refuses internal targets', async () => {
        mock.onPost('https://peer.example/consumer/import').reply(
            307,
            undefined,
            { location: 'http://127.0.0.1/consumer/import' }
        );
        let error: any;
        try {
            await guardedPost('https://peer.example/consumer/import', { a: 1 });
        } catch (e) {
            error = e;
        }
        expect(error).to.not.equal(undefined);
        expect(mock.history.post.length).to.equal(1);
        expect(mock.history.post[0].maxRedirects).to.equal(0);

        error = undefined;
        try {
            await guardedPost('http://192.168.0.10/consumer/import', { a: 1 });
        } catch (e) {
            error = e;
        }
        expect(error).to.be.instanceOf(SsrfError);
        expect(mock.history.post.length).to.equal(1);
    });
});

describe('SSRF guard connection-time lookup (PDC-002)', () => {
    let server: http.Server;
    let port: number;
    let adapter: any;

    before(async () => {
        server = http.createServer((req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ internal: true }));
        });
        await new Promise<void>((resolve) =>
            server.listen(0, '127.0.0.1', resolve)
        );
        port = (server.address() as AddressInfo).port;
    });

    after(() => {
        server.close();
    });

    beforeEach(() => {
        delete process.env.SSRF_ALLOWED_HOSTS;
        adapter = axios.defaults.adapter;
        axios.defaults.adapter = 'http';
    });

    afterEach(() => {
        axios.defaults.adapter = adapter;
        sinon.restore();
        delete process.env.SSRF_ALLOWED_HOSTS;
    });

    it('refuses at connection time a name re-bound to loopback after the check', async () => {
        sinon
            .stub(dns.promises, 'lookup')
            .resolves([{ address: '93.184.216.34', family: 4 }] as any);
        let error: any;
        try {
            await guardedGet(`http://localhost:${port}/`);
        } catch (e) {
            error = e;
        }
        expect(error).to.not.equal(undefined);
        expect(`${error.message} ${error.cause?.message ?? ''}`).to.contain(
            'is not allowed'
        );
    });

    it('lets an allowlisted internal host through', async () => {
        process.env.SSRF_ALLOWED_HOSTS = 'localhost';
        const response = await guardedGet(`http://localhost:${port}/`);
        expect(response.data).to.deep.equal({ internal: true });
    });
});
