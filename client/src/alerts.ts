export interface AlertSettings {
    enabled: boolean;
    sound: boolean;
}

const STORAGE_KEY = 'trackerAlerts';

const DEFAULT_SETTINGS: AlertSettings = {
    enabled: false,
    sound: false
};

export function loadAlertSettings(): AlertSettings {
    try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (!raw) return { ...DEFAULT_SETTINGS };
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_SETTINGS };
        const record = parsed as Record<string, unknown>;
        return {
            enabled: record.enabled === true,
            sound: record.sound === true
        };
    } catch {
        return { ...DEFAULT_SETTINGS };
    }
}

export function saveAlertSettings(settings: AlertSettings): void {
    try {
        const clean: AlertSettings = {
            enabled: settings.enabled === true,
            sound: settings.sound === true
        };
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
    } catch {
        return;
    }
}

export async function requestNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
    try {
        if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
        if (Notification.permission !== 'default') return Notification.permission;
        return await Notification.requestPermission();
    } catch {
        return 'unsupported';
    }
}

function beep(): void {
    try {
        const AudioCtor = window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtor) return;
        const context = new AudioCtor();
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        const startAt = context.currentTime;
        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(880, startAt);
        gain.gain.setValueAtTime(0.0001, startAt);
        gain.gain.exponentialRampToValueAtTime(0.12, startAt + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, startAt + 0.28);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.start(startAt);
        oscillator.stop(startAt + 0.3);
        oscillator.onended = () => {
            void context.close().catch(() => undefined);
        };
        if (context.state === 'suspended') {
            void context.resume().catch(() => undefined);
        }
    } catch {
        return;
    }
}

export function notifyStateChange(
    contactLabel: string,
    from: string,
    to: string,
    settings: AlertSettings
): void {
    try {
        if (!settings || settings.enabled !== true) return;
        if (!from || !to || from === to) return;

        if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
            try {
                new Notification('Consented test state changed', {
                    body: `${contactLabel}: estimated state changed from ${from} to ${to}.`,
                    tag: `tracker-state-${contactLabel}`
                });
            } catch {
                void 0;
            }
        }

        if (settings.sound === true) beep();
    } catch {
        return;
    }
}
