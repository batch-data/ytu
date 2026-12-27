/*
 * Settings UI for Discord Rich Presence (YouTube Unchanged).
 */

import { t } from 'i18next';
import qrcode from 'qrcode-npm';
import { configRead, configWrite } from '../config.js';
import {
    showModal,
    buttonItem,
    overlayPanelItemListRenderer,
    overlayMessageRenderer,
    scrollPaneRenderer,
    QrCodeRenderer,
    showToast
} from './ytUI.js';
import {
    refreshProfile,
    getCachedProfile,
    getProfileAndStatus,
    getRedirectUri,
    startDiscordConnect,
    logoutDiscord,
    validApplicationId,
    getConfiguredApplicationId,
    forcePublish,
    resolveRpcMode
} from '../features/discordRPC.js';
import { beginQrAuthorization, pollQrAuthorization } from '../features/discordRpcInline.js';

const ACCOUNT_MODAL_ID = 'tt-discord-account';
const APPID_MODAL_ID = 'tt-discord-appid';
const CONNECT_MODAL_ID = 'tt-discord-connect-confirm';
const QR_MODAL_ID = 'tt-discord-qr';

let appIdDraft = '';
let appIdError = '';
let qrPollTimer = null;
let qrCurrentState = null;
let qrProfile = null;
let qrUrl = '';

function action(name, parameters) {
    return { customAction: { action: name, parameters: parameters || {} } };
}

function item(title, subtitle, icon, commands) {
    return buttonItem({ title: title, subtitle: subtitle }, icon ? { icon: icon } : null, commands);
}

function accountModalHeader() {
    return {
        title: t('settings.options.discordRPC.accountTitle'),
        subtitle: t('settings.options.discordRPC.accountSubtitle')
    };
}

export function showDiscordAccountModal(update) {
    const modalId = ACCOUNT_MODAL_ID;
    showModal(accountModalHeader(), overlayPanelItemListRenderer([
        overlayMessageRenderer(t('settings.options.discordRPC.loading'))
    ]), modalId, !!update);

    getProfileAndStatus().then((result) => {
        renderAccountModal(result.profile, result.status);
    }).catch(() => {
        renderAccountModal(null, { connected: false, serviceUnavailable: true });
    });
}

function renderAccountModal(profile, status) {
    const items = [];

    if (!profile) {
        items.push(overlayMessageRenderer(t('settings.options.discordRPC.notSignedIn')));
        items.push(item(
            t('settings.options.discordRPC.refresh'),
            t('settings.options.discordRPC.refreshSubtitle'),
            'SYSTEM_UPDATE',
            [action('DISCORD_ACCOUNT_SHOW', { update: true })]
        ));
        items.push(item(
            t('settings.options.discordRPC.aboutTitle'),
            t('settings.options.discordRPC.aboutSubtitle'),
            'HELP',
            [action('DISCORD_ABOUT_SHOW')]
        ));
        showModal(accountModalHeader(), overlayPanelItemListRenderer(items, 0), ACCOUNT_MODAL_ID, true);
        return;
    }

    items.push(overlayMessageRenderer(t('settings.options.discordRPC.currentProfile', { profile: profile.name })));

    if (status && status.serviceUnavailable) {
        items.push(overlayMessageRenderer(t('settings.options.discordRPC.serviceUnavailable')));
        items.push(item(
            t('settings.options.discordRPC.refresh'),
            t('settings.options.discordRPC.refreshSubtitle'),
            'SYSTEM_UPDATE',
            [action('DISCORD_ACCOUNT_SHOW', { update: true })]
        ));
        items.push(item(
            t('settings.options.discordRPC.aboutTitle'),
            t('settings.options.discordRPC.aboutSubtitle'),
            'HELP',
            [action('DISCORD_ABOUT_SHOW')]
        ));
        showModal(accountModalHeader(), overlayPanelItemListRenderer(items, 0), ACCOUNT_MODAL_ID, true);
        return;
    }

    const applicationId = getConfiguredApplicationId();
    const hasApplicationId = validApplicationId(applicationId);

    if (!hasApplicationId) {
        items.push(overlayMessageRenderer(t('settings.options.discordRPC.needApplicationId')));
    } else if (status && status.connected) {
        items.push(overlayMessageRenderer(t('settings.options.discordRPC.connectedAs', {
            username: status.username || 'Discord'
        })));
        items.push(item(
            t('settings.options.discordRPC.logout'),
            t('settings.options.discordRPC.logoutSubtitle', {
                username: status.username || 'Discord',
                profile: profile.name
            }),
            'PRIVACY_UNLISTED',
            [action('DISCORD_LOGOUT')]
        ));
    } else {
        items.push(overlayMessageRenderer(t('settings.options.discordRPC.notConnected')));
        items.push(item(
            t('settings.options.discordRPC.connect'),
            t('settings.options.discordRPC.connectSubtitle', { profile: profile.name }),
            'OPEN_IN_NEW',
            [action('DISCORD_CONNECT')]
        ));
    }

    items.push(item(
        t('settings.options.discordRPC.applicationIdTitle'),
        hasApplicationId ? applicationId : t('settings.options.discordRPC.applicationIdNotSet'),
        'SETTINGS',
        [action('DISCORD_APPID_SHOW')]
    ));
    items.push(item(
        t('settings.options.discordRPC.aboutTitle'),
        t('settings.options.discordRPC.aboutSubtitle'),
        'HELP',
        [action('DISCORD_ABOUT_SHOW')]
    ));
    items.push(item(
        t('settings.options.discordRPC.refresh'),
        t('settings.options.discordRPC.refreshSubtitle'),
        'SYSTEM_UPDATE',
        [action('DISCORD_ACCOUNT_SHOW', { update: true })]
    ));

    showModal(accountModalHeader(), overlayPanelItemListRenderer(items, 0), ACCOUNT_MODAL_ID, true);
}

export function showDiscordAppIdModal(update) {
    if (!update) {
        appIdDraft = getConfiguredApplicationId();
        appIdError = '';
    }
    renderAppIdModal(!!update);
}

function appIdModalHeader() {
    return {
        title: t('settings.options.discordRPC.applicationIdTitle'),
        subtitle: t('settings.options.discordRPC.applicationIdSubtitle')
    };
}

function renderAppIdModal(update) {
    const items = [];
    if (appIdError) items.push(overlayMessageRenderer(t('settings.options.discordRPC.applicationIdInvalid')));
    items.push(overlayMessageRenderer(appIdDraft ? t('settings.options.discordRPC.applicationIdCurrent', { id: appIdDraft }) : t('settings.options.discordRPC.applicationIdNotSet')));

    const digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];
    digits.forEach((digit) => {
        items.push(item(
            digit,
            null,
            null,
            [action('DISCORD_APPID_INPUT', { key: digit })]
        ));
    });
    items.push(item(
        t('settings.options.discordRPC.applicationIdBackspace'),
        null,
        null,
        [action('DISCORD_APPID_INPUT', { key: 'backspace' })]
    ));
    items.push(item(
        t('settings.options.discordRPC.applicationIdClear'),
        null,
        null,
        [action('DISCORD_APPID_INPUT', { key: 'clear' })]
    ));
    if (validApplicationId(appIdDraft)) {
        items.push(item(
            t('settings.options.discordRPC.applicationIdSave'),
            t('settings.options.discordRPC.applicationIdSaveSubtitle'),
            'CHECK_BOX',
            [
                { signalAction: { signal: 'POPUP_BACK' } },
                action('DISCORD_APPID_SAVE')
            ]
        ));
    } else {
        items.push(item(
            t('settings.options.discordRPC.applicationIdSave'),
            t('settings.options.discordRPC.applicationIdInvalid'),
            'CHECK_BOX_OUTLINE_BLANK',
            [action('DISCORD_APPID_INPUT', { key: 'invalid' })]
        ));
    }
    items.push(item(
        t('common.back'),
        null,
        'SKIP_PREVIOUS',
        [{ signalAction: { signal: 'POPUP_BACK' } }]
    ));

    showModal(appIdModalHeader(), overlayPanelItemListRenderer(items, 0), APPID_MODAL_ID, update);
}

export function handleDiscordAppIdInput(parameters) {
    const key = parameters && parameters.key;
    if (key === 'clear') {
        appIdDraft = '';
        appIdError = '';
    } else if (key === 'backspace') {
        appIdDraft = appIdDraft.slice(0, -1);
        appIdError = '';
    } else if (key === 'invalid') {
        appIdError = 'invalid';
    } else if (typeof key === 'string' && /^[0-9]$/.test(key) && appIdDraft.length < 25) {
        appIdDraft += key;
        appIdError = '';
    }
    renderAppIdModal(true);
}

export function saveDiscordAppId() {
    if (!validApplicationId(appIdDraft)) return false;
    configWrite('discordApplicationId', appIdDraft);
    appIdError = '';
    showToast(t('settings.options.discordRPC.applicationIdSaved.title'), t('settings.options.discordRPC.applicationIdSaved.subtitle'));
    forcePublish();
    return true;
}

export function showDiscordAboutModal() {
    resolveRpcMode().then(() => {
        renderDiscordAboutModal();
    });
}

function renderDiscordAboutModal() {
    const lines = [
        t('settings.options.discordRPC.about.purpose'),
        t('settings.options.discordRPC.about.profiles'),
        t('settings.options.discordRPC.about.setup1'),
        t('settings.options.discordRPC.about.redirect', { uri: getRedirectUri() }),
        t('settings.options.discordRPC.about.redirectBoth'),
        t('settings.options.discordRPC.about.setup2'),
        t('settings.options.discordRPC.about.privacy'),
        t('settings.options.discordRPC.about.troubleshoot')
    ];
    showModal({
        title: t('settings.options.discordRPC.aboutTitle'),
        subtitle: t('settings.options.discordRPC.aboutSubtitle')
    }, scrollPaneRenderer(lines.map((line) => overlayMessageRenderer(line))), 'tt-discord-about', false);
}

export function showDiscordConnectConfirm() {
    Promise.all([refreshProfile(true, true), resolveRpcMode()]).then((results) => {
        const profile = results[0];
        const mode = results[1];
        if (!profile) {
            showToast(t('settings.options.discordRPC.notSignedInTitle'), t('settings.options.discordRPC.notSignedInSubtitle'));
            return;
        }
        const applicationId = getConfiguredApplicationId();
        if (!validApplicationId(applicationId)) {
            showToast(t('settings.options.discordRPC.needApplicationIdTitle'), t('settings.options.discordRPC.needApplicationIdSubtitle'));
            showDiscordAppIdModal(false);
            return;
        }
        if (mode === 'inline') {
            startQrConnect(profile);
            return;
        }
        showModal({
            title: t('settings.options.discordRPC.connectConfirmTitle'),
            subtitle: t('settings.options.discordRPC.connectConfirmSubtitle')
        }, overlayPanelItemListRenderer([
            overlayMessageRenderer(t('settings.options.discordRPC.connectConfirmMessage', { profile: profile.name })),
            item(
                t('settings.options.discordRPC.connectConfirmOpen'),
                t('settings.options.discordRPC.connectConfirmOpenSubtitle'),
                'OPEN_IN_NEW',
                [action('DISCORD_CONNECT_CONFIRM')]
            ),
            item(
                t('common.back'),
                null,
                'SKIP_PREVIOUS',
                [{ signalAction: { signal: 'POPUP_BACK' } }]
            )
        ], 1), CONNECT_MODAL_ID, false);
    });
}

export function confirmDiscordConnect() {
    startDiscordConnect().then((authorizeUrl) => {
        // On Android TV the Companion app already opened the external browser.
        if (window.h5vcc && window.h5vcc.tizentube && /Android/i.test(navigator.userAgent || '')) return;
        window.location.href = authorizeUrl;
    }).catch((err) => {
        const code = err && err.code;
        if (code === 'not_signed_in') {
            showToast(t('settings.options.discordRPC.notSignedInTitle'), t('settings.options.discordRPC.notSignedInSubtitle'));
        } else if (code === 'missing_application_id') {
            showToast(t('settings.options.discordRPC.needApplicationIdTitle'), t('settings.options.discordRPC.needApplicationIdSubtitle'));
            showDiscordAppIdModal(false);
        } else if (err && err.message === 'invalid_client_id') {
            showToast(t('settings.options.discordRPC.applicationIdInvalidTitle'), t('settings.options.discordRPC.applicationIdInvalid'));
            showDiscordAppIdModal(false);
        } else {
            showToast(t('settings.options.discordRPC.connectFailedTitle'), t('settings.options.discordRPC.connectFailedSubtitle'));
            showDiscordAccountModal(true);
        }
    });
}

function makeQrImage(text) {
    try {
        const qr = qrcode.qrcode(10, 'M');
        qr.addData(text);
        qr.make();
        const tag = qr.createImgTag(8, 8);
        const match = tag.match(/src="([^"]+)"/);
        return match ? match[1] : '';
    } catch (e) {
        return '';
    }
}

function stopQrPolling() {
    if (qrPollTimer) {
        clearTimeout(qrPollTimer);
        qrPollTimer = null;
    }
    qrCurrentState = null;
}

function showQrModal(profile, qrUrlValue, status, extra, update) {
    const items = [];
    if (status === 'waiting') {
        items.push(overlayMessageRenderer(t('settings.options.discordRPC.qrScanMessage', { profile: profile.name })));
        const qrImage = makeQrImage(qrUrlValue);
        if (qrImage) items.push(QrCodeRenderer(qrImage));
        items.push(item(
            t('settings.options.discordRPC.qrWaiting'),
            t('settings.options.discordRPC.qrWaitingSubtitle'),
            'TIMER',
            [action('DISCORD_QR_CHECK')]
        ));
        items.push(item(
            t('common.back'),
            null,
            'SKIP_PREVIOUS',
            [action('DISCORD_QR_CANCEL'), { signalAction: { signal: 'POPUP_BACK' } }]
        ));
    } else if (status === 'success') {
        items.push(overlayMessageRenderer(t('settings.options.discordRPC.qrSuccess', { username: extra || 'Discord' })));
        items.push(item(
            t('settings.options.discordRPC.qrDone'),
            t('settings.options.discordRPC.qrDoneSubtitle'),
            'CHECK_BOX',
            [
                { signalAction: { signal: 'POPUP_BACK' } },
                action('DISCORD_ACCOUNT_SHOW', { update: true })
            ]
        ));
        items.push(item(
            t('common.back'),
            null,
            'SKIP_PREVIOUS',
            [action('DISCORD_ACCOUNT_SHOW', { update: true }), { signalAction: { signal: 'POPUP_BACK' } }]
        ));
    } else if (status === 'expired') {
        items.push(overlayMessageRenderer(t('settings.options.discordRPC.qrExpired')));
        items.push(item(
            t('settings.options.discordRPC.qrTryAgain'),
            t('settings.options.discordRPC.qrTryAgainSubtitle'),
            'SYSTEM_UPDATE',
            [action('DISCORD_QR_RETRY')]
        ));
        items.push(item(t('common.back'), null, 'SKIP_PREVIOUS', [{ signalAction: { signal: 'POPUP_BACK' } }]));
    } else {
        items.push(overlayMessageRenderer(t('settings.options.discordRPC.qrFailed', { error: extra || 'Unknown error' })));
        items.push(item(
            t('settings.options.discordRPC.qrTryAgain'),
            t('settings.options.discordRPC.qrTryAgainSubtitle'),
            'SYSTEM_UPDATE',
            [action('DISCORD_QR_RETRY')]
        ));
        items.push(item(t('common.back'), null, 'SKIP_PREVIOUS', [{ signalAction: { signal: 'POPUP_BACK' } }]));
    }
    showModal({
        title: t('settings.options.discordRPC.accountTitle'),
        subtitle: t('settings.options.discordRPC.qrTitleSubtitle')
    }, overlayPanelItemListRenderer(items, 0), QR_MODAL_ID, !!update);
}

function handleQrResult(profile, qrUrlValue, state, result) {
    if (qrCurrentState !== state) return;
    if (result.status === 'pending') {
        scheduleQrPoll(profile, qrUrlValue, state);
        return;
    }
    qrCurrentState = null;
    if (result.status === 'success') {
        forcePublish();
        showQrModal(profile, null, 'success', result.username, true);
    } else if (result.status === 'expired') {
        showQrModal(profile, null, 'expired', '', true);
    } else {
        showQrModal(profile, qrUrlValue, 'error', result.error, true);
    }
}

function scheduleQrPoll(profile, qrUrlValue, state) {
    if (qrCurrentState !== state) return;
    qrPollTimer = setTimeout(() => {
        qrPollTimer = null;
        if (qrCurrentState !== state) return;
        pollQrAuthorization(state).then((result) => {
            handleQrResult(profile, qrUrlValue, state, result);
        });
    }, 1500);
}

function startQrConnect(profile) {
    stopQrPolling();
    qrProfile = profile;
    beginQrAuthorization(profile.id, profile.name, getConfiguredApplicationId()).then((started) => {
        qrCurrentState = started.state;
        qrProfile = profile;
        qrUrl = started.qrUrl;
        showQrModal(profile, started.qrUrl, 'waiting', '', false);
        scheduleQrPoll(profile, started.qrUrl, started.state);
    }).catch(() => {
        showToast(t('settings.options.discordRPC.connectFailedTitle'), t('settings.options.discordRPC.connectFailedSubtitle'));
    });
}

export function cancelQrConnect() {
    stopQrPolling();
}

export function retryQrConnect() {
    const profile = qrProfile || getCachedProfile();
    stopQrPolling();
    if (profile) startQrConnect(profile);
}

export function checkQrNow() {
    if (!qrCurrentState || !qrProfile) return;
    if (qrPollTimer) {
        clearTimeout(qrPollTimer);
        qrPollTimer = null;
    }
    const state = qrCurrentState;
    const profile = qrProfile;
    const qrUrlValue = qrUrl;
    pollQrAuthorization(state).then((result) => {
        handleQrResult(profile, qrUrlValue, state, result);
    });
}

export function logoutDiscordFromUI() {
    const profile = getCachedProfile();
    if (!profile) {
        showDiscordAccountModal(true);
        return;
    }
    logoutDiscord(profile.id).then(() => {
        showToast(t('settings.options.discordRPC.loggedOutToastTitle'), t('settings.options.discordRPC.loggedOutToastSubtitle'));
    }).catch(() => {
        showToast(t('settings.options.discordRPC.logoutFailedTitle'), t('settings.options.discordRPC.logoutFailedSubtitle'));
    }).then(() => {
        showDiscordAccountModal(true);
    });
}
