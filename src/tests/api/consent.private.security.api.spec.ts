import { expect } from 'chai';
import { startServer, AppServer } from '../../server';
import request from 'supertest';
import { config, setupEnvironment } from '../../config/environment';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config({ path: '.env.test' });

describe('Private consent routes require authentication (PDC-005)', () => {
    let serverInstance: AppServer;
    let mongoServer: MongoMemoryServer;
    process.env.NODE_ENV = 'test';

    before(async () => {
        mongoServer = await MongoMemoryServer.create();
        await mongoose.connect(mongoServer.getUri());
        setupEnvironment('test');
        serverInstance = await startServer(config.port);
    });

    after(async () => {
        serverInstance.server.close();
        await mongoose.connection.close();
        await mongoServer.stop();
    });

    it('refuses an anonymous consent grant', async () => {
        const response = await request(serverInstance.app)
            .post('/private/consent')
            .send({
                data: [],
                privacyNoticeId: '65eed1cd59f9242b784f2494',
                userId: 'someone',
            });
        expect(response.status).to.equal(401);
    });

    it('refuses an anonymous data exchange trigger', async () => {
        const response = await request(serverInstance.app)
            .post('/private/consent/65eed1cd59f9242b784f2494/data-exchange')
            .send({ userId: 'someone' });
        expect(response.status).to.equal(401);
    });

    it('refuses an anonymous privacy notice read', async () => {
        const response = await request(serverInstance.app).get(
            '/private/consent/someone/privacy-notices/65eed1cd59f9242b784f2494'
        );
        expect(response.status).to.equal(401);
    });
});
