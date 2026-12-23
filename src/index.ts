

const debugMode = process.argv.includes('--debug') || process.argv.includes('-d');
const originalConsoleLog = console.log;
const originalStdoutWrite = process.stdout.write.bind(process.stdout);

const shouldSuppressOutput = (message: string): boolean => {
    return message.includes('Closing session:') ||
           message.includes('SessionEntry') ||
           message.includes('_chains') ||
           message.includes('registrationId') ||
           message.includes('currentRatchet') ||
           message.includes('ephemeralKeyPair') ||
           message.includes('pendingPreKey') ||
           message.includes('indexInfo') ||
           message.includes('baseKey') ||
           message.includes('remoteIdentityKey') ||
           message.includes('lastRemoteEphemeralKey') ||
           message.includes('previousCounter') ||
           message.includes('rootKey') ||
           message.includes('signedKeyId') ||
           message.includes('preKeyId') ||
           message.includes('<Buffer');
};

if (!debugMode) {
    console.log = (...args: any[]) => {
        const message = String(args[0] || '');
        if (!shouldSuppressOutput(message)) {
            originalConsoleLog(...args);
        }
    };

    process.stdout.write = ((chunk: any, encoding?: any, callback?: any): boolean => {
        const message = String(chunk);
        if (shouldSuppressOutput(message)) {
            if (typeof encoding === 'function') {
                encoding();
            } else if (typeof callback === 'function') {
                callback();
            }
            return true;
        }
        return originalStdoutWrite(chunk, encoding, callback);
    }) as typeof process.stdout.write;
}

import '@whiskeysockets/baileys';
import makeWASocket, { DisconnectReason, useMultiFileAuthState } from '@whiskeysockets/baileys';
import { pino } from 'pino';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import { WhatsAppTracker } from './tracker.js';
import * as readline from 'readline';

if (debugMode) {
    originalConsoleLog('🔍 Debug mode enabled\n');
} else {
    originalConsoleLog('📊 Normal mode (important outputs only)\n');
    originalConsoleLog('💡 Tip: Use --debug or -d for detailed debug output\n');
}

let currentTargetJid: string | null = null;
let currentTracker: WhatsAppTracker | null = null;

async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');

    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        markOnlineOnConnect: true,
    });

    originalConsoleLog('🔌 Connecting to WhatsApp... (use the --debug flag for more details)');

    let isConnected = false;

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            isConnected = false;
            if (currentTracker) {
                currentTracker.stopTracking();
                currentTracker = null;
            }

            const shouldReconnect = (lastDisconnect?.error as Boom)?.output?.statusCode !== DisconnectReason.loggedOut;
            if (debugMode) {
                originalConsoleLog('connection closed due to ', lastDisconnect?.error, ', reconnecting ', shouldReconnect);
            }
            if (shouldReconnect) {
                setTimeout(connectToWhatsApp, 5000);
            }
        } else if (connection === 'open') {
            originalConsoleLog('✅ Connected to WhatsApp');
            isConnected = true;

            if (currentTargetJid) {
                if (debugMode) {
                    originalConsoleLog(`Resuming tracking for masked target...`);
                }
                currentTracker = new WhatsAppTracker(sock, currentTargetJid, debugMode);
                currentTracker.startTracking();
            } else {
                askForTarget();
            }
        } else {
            if (debugMode) {
                originalConsoleLog('connection update', update);
            }
        }
    });

    sock.ev.on('creds.update', saveCreds);

    const askForTarget = () => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });

        rl.question('Consent check: type OWN for your own number or AGREED if the person explicitly agreed, then number. Example: OWN 491701234567: ', async (number) => {
            const consentOk = /^\s*(OWN|AGREED)\b/i.test(number); const cleanNumber = number.replace(/\D/g, ''); if (!consentOk) { originalConsoleLog('Consent required. Start with OWN or AGREED.'); rl.close(); askForTarget(); return; }

            if (cleanNumber.length < 10) {
                originalConsoleLog('Invalid number format. Please try again.');
                rl.close();
                askForTarget();
                return;
            }

            const targetJid = cleanNumber + '@s.whatsapp.net';

            if (debugMode) {
                originalConsoleLog(`Verifying masked target...`);
            }
            try {
                const results = await sock.onWhatsApp(targetJid);
                const result = results?.[0];

                if (result?.exists) {
                    currentTargetJid = result.jid;
                    currentTracker = new WhatsAppTracker(sock, result.jid, debugMode);
                    currentTracker.startTracking();
                    originalConsoleLog(`✅ Tracking started for masked target`);
                    rl.close();
                } else {
                    originalConsoleLog('❌ Number not registered on WhatsApp.');
                    rl.close();
                    askForTarget();
                }
            } catch (err) {
                console.error('Error verifying number:', err);
                rl.close();
                askForTarget();
            }
        });
    };
}

connectToWhatsApp();
