"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var GenelecUnicast_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.GenelecUnicast = void 0;
const Network_1 = require("system/Network");
const SimpleHTTP_1 = require("system/SimpleHTTP");
const Driver_1 = require("system_lib/Driver");
const Metadata_1 = require("system_lib/Metadata");
const kMinLevel = -130;
const kMaxLevel = 0;
const kVolumeCurve = 60;
const kMaxProfile = 5;
const kPollMs = 10000;
const kRetryMs = 30000;
const kMinSendIntervalMs = 100;
const kWakePollMs = 200;
const kWakeTimeoutMs = 10000;
const kSettleMs = 500;
const kBootHoldMs = 5000;
const kMulticastDriver = "GenelecMulticast";
const kFollowedProps = ["level", "mute", "profile", "standby", "boot"];
let GenelecUnicast = GenelecUnicast_1 = class GenelecUnicast extends Driver_1.Driver {
    socket;
    _mute = false;
    _level = kMinLevel;
    _profile = 0;
    _startupProfile = 0;
    _connected = false;
    _zone = "";
    _active = false;
    _boot = false;
    _aoipName = "";
    _enableAoIP01 = false;
    _enableAoIP02 = false;
    _enableAnalog = false;
    auth;
    known = {
        level: kMinLevel,
        mute: false,
        profile: 0,
        startupProfile: 0,
        aoip01: false,
        aoip02: false,
        analog: false,
    };
    pending = {};
    sending = false;
    pollMs = kPollMs;
    poller;
    refreshing = false;
    refreshAgain = false;
    needFullRead = true;
    staticRead = false;
    waking = false;
    lostReported = false;
    discarded = false;
    followMulticast = false;
    _group = "";
    groupRead = false;
    followed = {};
    settleTimer;
    bootHold;
    toConfirm = {};
    constructor(socket) {
        super(socket);
        this.socket = socket;
        socket.subscribe("finish", () => this.discard());
        if (socket.enabled) {
            const options = GenelecUnicast_1.parseOptions(socket.options, socket.fullName);
            if (options.auth) {
                this.auth = "Basic " + this.toBase64(options.auth);
            }
            else {
                console.warn("No credentials in driver options, trying default");
                this.auth = "Basic YWRtaW46YWRtaW4=";
            }
            if (options.pollSec !== undefined) {
                if (typeof options.pollSec === "number" && options.pollSec >= 0)
                    this.pollMs = options.pollSec && Math.max(1, options.pollSec) * 1000;
                else
                    console.warn(socket.fullName + " ignored pollSec " + options.pollSec);
            }
            if (options.followMulticast === true)
                this.followMulticast = true;
            this.refresh();
            this.schedulePoll();
        }
    }
    discard() {
        this.discarded = true;
        if (this.poller) {
            this.poller.cancel();
            this.poller = undefined;
        }
        if (this.settleTimer) {
            this.settleTimer.cancel();
            this.settleTimer = undefined;
        }
        if (this.bootHold) {
            this.bootHold.cancel();
            this.bootHold = undefined;
        }
        this.unfollowAll();
        this.pending = {};
    }
    static parseOptions(options, device) {
        const text = (options || "").trim();
        if (text.charAt(0) !== "{")
            return { auth: text };
        try {
            return JSON.parse(text);
        }
        catch (err) {
            console.error(device + " driver options are not valid JSON, using defaults: " + err);
            return {};
        }
    }
    schedulePoll() {
        this.poller = wait(this.pollMs || kRetryMs);
        this.poller.then(() => {
            this.poller = undefined;
            if (this.discarded)
                return;
            if (this.followMulticast)
                this.followGroup();
            if (this.pollMs || this.needFullRead)
                this.refresh().then(() => {
                    if (!this.discarded)
                        this.schedulePoll();
                });
            else
                this.schedulePoll();
        });
    }
    async refresh() {
        if (this.refreshing) {
            this.refreshAgain = true;
            return;
        }
        this.refreshing = true;
        try {
            do {
                this.refreshAgain = false;
                await this.readState();
            } while (this.refreshAgain && !this.discarded);
        }
        finally {
            this.refreshing = false;
        }
    }
    async readState() {
        if (!(await this.getPowerStatus()))
            return;
        if (!this.staticRead)
            this.staticRead = (await this.getZone()) && (await this.getAOIPName());
        if (!this.groupRead)
            this.groupRead = await this.getGroup();
        if (this.followMulticast)
            this.followGroup();
        if (!this._active)
            return;
        const full = this.needFullRead;
        const volumeRead = await this.getVolumeLevel();
        const profileRead = await this.getProfileList();
        if (full && volumeRead && profileRead && (await this.getInputSources()))
            this.needFullRead = false;
    }
    async getGroup() {
        try {
            const response = await this.sendRequest("network/ipv4");
            if (!response)
                return false;
            const data = response.interpreted;
            const group = data.volIp && data.volIp !== "0.0.0.0"
                ? data.volIp + ":" + data.volPort
                : "";
            if (group !== this._group) {
                this.unfollowAll();
                this._group = group;
            }
            return true;
        }
        catch (err) {
            console.error("Failed to read multicast group:", err);
            return false;
        }
    }
    followGroup() {
        if (!this._group)
            return;
        for (const name in Network_1.Network) {
            if (this.followed[name])
                continue;
            const device = Network_1.Network[name];
            if (device.driverName === kMulticastDriver &&
                device.groupAddress + ":" + device.groupPort === this._group) {
                const accessors = [];
                for (const prop of kFollowedProps) {
                    let live = false;
                    const accessor = this.getProperty("Network." + name + "." + prop, (value) => {
                        if (live)
                            this.groupChanged(prop, value);
                        else
                            live = true;
                    });
                    if (accessor.available)
                        live = true;
                    accessors.push(accessor);
                }
                this.followed[name] = accessors;
                console.info(this.socket.fullName + " follows multicast device " + name);
            }
        }
    }
    unfollowAll() {
        for (const name in this.followed)
            for (const accessor of this.followed[name])
                accessor.close();
        this.followed = {};
    }
    groupChanged(prop, value) {
        if (this.discarded)
            return;
        const mirror = this._active;
        switch (prop) {
            case "level": {
                const level = this.roundLevel(Number(value));
                if (mirror && !isNaN(level) && level !== this._level) {
                    this._level = level;
                    this.changed("level");
                    this.changed("volumeFader");
                }
                this.toConfirm["audio/volume"] = true;
                break;
            }
            case "mute": {
                const mute = !!value;
                if (mirror && mute !== this._mute) {
                    this._mute = mute;
                    this.changed("mute");
                }
                this.toConfirm["audio/volume"] = true;
                break;
            }
            case "profile": {
                const profile = Number(value);
                if (mirror && !isNaN(profile) && profile !== this._profile) {
                    this._profile = profile;
                    this.changed("profile");
                }
                this.toConfirm["profile/list"] = true;
                break;
            }
            case "standby":
            case "boot":
                if (!value)
                    return;
                this.toConfirm["device/pwr"] = true;
                break;
        }
        if (this.settleTimer)
            this.settleTimer.cancel();
        this.settleTimer = wait(kSettleMs);
        this.settleTimer.then(() => {
            this.settleTimer = undefined;
            if (!this.discarded)
                this.confirmGroup();
        });
    }
    async confirmGroup() {
        const endPoints = this.toConfirm;
        this.toConfirm = {};
        if (endPoints["device/pwr"])
            await this.getPowerStatus();
        if (endPoints["audio/volume"])
            await this.getVolumeLevel();
        if (endPoints["profile/list"])
            await this.getProfileList();
    }
    async getVolumeLevel() {
        try {
            const response = await this.sendRequest("audio/volume");
            if (!response)
                return false;
            if (this.queueBusy())
                return true;
            const data = response.interpreted;
            const level = this.roundLevel(data.level);
            this.known.level = level;
            this.known.mute = data.mute;
            if (level !== this._level) {
                this._level = level;
                this.changed("level");
                this.changed("volumeFader");
            }
            if (data.mute !== this._mute) {
                this._mute = data.mute;
                this.changed("mute");
            }
            return true;
        }
        catch (err) {
            console.error("Failed to read volume:", err);
            return false;
        }
    }
    async getPowerStatus() {
        try {
            const response = await this.sendRequest("device/pwr");
            if (!response)
                return false;
            const data = response.interpreted;
            const active = data.state === "ACTIVE";
            if (active !== this._active) {
                this._active = active;
                this.changed("active");
            }
            return true;
        }
        catch (err) {
            console.error("Failed to read power:", err);
            return false;
        }
    }
    async getProfileList() {
        try {
            const response = await this.sendRequest("profile/list");
            if (!response)
                return false;
            if (this.queueBusy())
                return true;
            const data = response.interpreted;
            this.known.profile = data.selected;
            this.known.startupProfile = data.startup;
            if (data.selected !== this._profile) {
                this._profile = data.selected;
                this.changed("profile");
            }
            if (data.startup !== this._startupProfile) {
                this._startupProfile = data.startup;
                this.changed("startupProfile");
            }
            return true;
        }
        catch (err) {
            console.error("Failed to read profile:", err);
            return false;
        }
    }
    async getZone() {
        try {
            const response = await this.sendRequest("network/zone");
            if (!response)
                return false;
            const data = response.interpreted;
            this.zone = data.name;
            return true;
        }
        catch (err) {
            console.error("Failed to read zone:", err);
            return false;
        }
    }
    async getAOIPName() {
        try {
            const response = await this.sendRequest("aoip/dante/identity");
            if (!response)
                return false;
            const data = response.interpreted;
            this.aoipName = data.fname;
            return true;
        }
        catch (err) {
            console.error("Failed to read AoIP name:", err);
            return false;
        }
    }
    async getInputSources() {
        try {
            const response = await this.sendRequest("audio/inputs");
            if (!response)
                return false;
            if (this.queueBusy())
                return true;
            const data = response.interpreted;
            let aoip01 = false;
            let aoip02 = false;
            let analog = false;
            data.input.forEach((input) => {
                if (input === "AoIP01")
                    aoip01 = true;
                else if (input === "AoIP02")
                    aoip02 = true;
                else if (input === "A")
                    analog = true;
            });
            this.known.aoip01 = aoip01;
            this.known.aoip02 = aoip02;
            this.known.analog = analog;
            this.showInputs(aoip01, aoip02, analog);
            return true;
        }
        catch (err) {
            console.error("Failed to read inputs:", err);
            return false;
        }
    }
    get connected() {
        return this._connected;
    }
    set connected(value) {
        this._connected = value;
    }
    get mute() {
        return this._mute;
    }
    set mute(value) {
        this._mute = value;
        this.queueVolume();
    }
    get active() {
        return this._active;
    }
    set active(value) {
        if (!value)
            this._active = false;
        this.queue("device/pwr", {
            payload: () => ({ state: value ? "ACTIVE" : "STANDBY" }),
            accepted: () => {
                if (value)
                    this.awaitActive();
            },
            rejected: () => { },
        });
    }
    get boot() {
        return this._boot;
    }
    set boot(on) {
        this.releaseBoot();
        if (!on)
            return;
        this.queue("device/pwr", {
            payload: () => ({ state: "BOOT" }),
            accepted: () => { },
            rejected: () => { },
        });
        this._boot = true;
        this.bootHold = wait(kBootHoldMs);
        this.bootHold.then(() => {
            this.bootHold = undefined;
            if (!this.discarded)
                this.releaseBoot();
        });
    }
    releaseBoot() {
        if (this.bootHold) {
            this.bootHold.cancel();
            this.bootHold = undefined;
        }
        if (this._boot) {
            this._boot = false;
            this.changed("boot");
        }
    }
    async awaitActive() {
        if (this.waking)
            return;
        this.waking = true;
        try {
            for (let waited = 0; waited <= kWakeTimeoutMs; waited += kWakePollMs) {
                if (this.discarded)
                    return;
                const response = await this.sendRequest("device/pwr");
                const data = response && response.interpreted;
                if (data && data.state === "ACTIVE") {
                    this.needFullRead = true;
                    await this.refresh();
                    return;
                }
                await wait(kWakePollMs);
            }
            console.warn(this.socket.fullName +
                " did not report ACTIVE within " +
                kWakeTimeoutMs +
                " ms");
        }
        finally {
            this.waking = false;
        }
    }
    get level() {
        return this._level;
    }
    set level(value) {
        if (this.setLevel(value))
            this.changed("volumeFader");
    }
    get volumeFader() {
        return this._level <= kMinLevel
            ? 0
            : Math.pow(10, this._level / kVolumeCurve);
    }
    set volumeFader(value) {
        if (isNaN(value))
            return;
        const db = value > 0 ? (kVolumeCurve * Math.log(value)) / Math.LN10 : kMinLevel;
        if (this.setLevel(db))
            this.changed("level");
    }
    setLevel(db) {
        if (isNaN(db))
            return false;
        this._level = this.roundLevel(this.clampLevel(db));
        this.queueVolume();
        return true;
    }
    queueVolume() {
        this.queue("audio/volume", {
            payload: () => ({ level: this._level, mute: this._mute }),
            accepted: (sent) => {
                this.known.level = sent.level;
                this.known.mute = sent.mute;
            },
            rejected: () => {
                this._level = this.known.level;
                this._mute = this.known.mute;
                this.changed("level");
                this.changed("volumeFader");
                this.changed("mute");
            },
        });
    }
    get profile() {
        return this._profile;
    }
    set profile(value) {
        this.recall(value, false);
    }
    get startupProfile() {
        return this._startupProfile;
    }
    set startupProfile(value) {
        this.recall(value, true);
    }
    recall(value, startup) {
        const id = Math.round(value);
        if (!(id >= 0 && id <= kMaxProfile)) {
            console.warn(this.socket.fullName + " ignored profile " + value);
            return;
        }
        this._profile = id;
        if (startup)
            this._startupProfile = id;
        this.queue("profile/restore", {
            payload: () => ({ id: id, startup: startup }),
            accepted: (sent) => {
                this.known.profile = sent.id;
                if (sent.startup)
                    this.known.startupProfile = sent.id;
            },
            rejected: () => {
                this._profile = this.known.profile;
                this._startupProfile = this.known.startupProfile;
                this.changed("profile");
                this.changed("startupProfile");
            },
        });
        if (startup)
            this.changed("profile");
    }
    get enableAoIP01() {
        return this._enableAoIP01;
    }
    set enableAoIP01(value) {
        this._enableAoIP01 = value;
        this.queueInputs();
    }
    get enableAoIP02() {
        return this._enableAoIP02;
    }
    set enableAoIP02(value) {
        this._enableAoIP02 = value;
        this.queueInputs();
    }
    get enableAnalog() {
        return this._enableAnalog;
    }
    set enableAnalog(value) {
        this._enableAnalog = value;
        this.queueInputs();
    }
    get group() {
        return this._group;
    }
    get zone() {
        return this._zone;
    }
    set zone(value) {
        this._zone = value;
    }
    get aoipName() {
        return this._aoipName;
    }
    set aoipName(value) {
        this._aoipName = value;
    }
    queueInputs() {
        this.queue("audio/inputs", {
            payload: () => {
                const input = [];
                if (this._enableAoIP01)
                    input.push("AoIP01");
                if (this._enableAoIP02)
                    input.push("AoIP02");
                if (this._enableAnalog)
                    input.push("A");
                return { input: input };
            },
            accepted: (sent) => {
                const input = sent.input;
                this.known.aoip01 = input.indexOf("AoIP01") >= 0;
                this.known.aoip02 = input.indexOf("AoIP02") >= 0;
                this.known.analog = input.indexOf("A") >= 0;
            },
            rejected: () => {
                this.showInputs(this.known.aoip01, this.known.aoip02, this.known.analog);
            },
        });
    }
    showInputs(aoip01, aoip02, analog) {
        if (aoip01 !== this._enableAoIP01) {
            this._enableAoIP01 = aoip01;
            this.changed("enableAoIP01");
        }
        if (aoip02 !== this._enableAoIP02) {
            this._enableAoIP02 = aoip02;
            this.changed("enableAoIP02");
        }
        if (analog !== this._enableAnalog) {
            this._enableAnalog = analog;
            this.changed("enableAnalog");
        }
    }
    queue(endPoint, command) {
        if (this.discarded)
            return;
        this.pending[endPoint] = command;
        if (!this.sending)
            this.drain();
    }
    queueBusy() {
        if (this.sending)
            return true;
        for (const endPoint in this.pending)
            return true;
        return false;
    }
    async drain() {
        this.sending = true;
        let rejected = false;
        try {
            for (;;) {
                let endPoint;
                for (const key in this.pending) {
                    endPoint = key;
                    break;
                }
                if (endPoint === undefined || this.discarded)
                    break;
                const command = this.pending[endPoint];
                delete this.pending[endPoint];
                const payload = command.payload();
                if (await this.sendCommand(endPoint, payload))
                    command.accepted(payload);
                else {
                    command.rejected();
                    rejected = true;
                }
                await wait(kMinSendIntervalMs);
            }
        }
        finally {
            this.sending = false;
        }
        if (rejected && !this.discarded) {
            this.needFullRead = true;
            this.refresh();
        }
    }
    async sendCommand(endPoint, payload) {
        if (!this.socket.enabled) {
            this.connected = false;
            return false;
        }
        try {
            await SimpleHTTP_1.SimpleHTTP.newRequest(`http://${this.socket.address}:${this.socket.port}/public/v1/${endPoint}`)
                .header("Authorization", this.auth)
                .put(JSON.stringify(payload));
            this.inContact();
            return true;
        }
        catch (err) {
            this.requestFailed(err);
            return false;
        }
    }
    async sendRequest(endPoint) {
        if (!this.socket.enabled) {
            this.connected = false;
            return undefined;
        }
        try {
            const response = await SimpleHTTP_1.SimpleHTTP.newRequest(`http://${this.socket.address}:${this.socket.port}/public/v1/${endPoint}`, { interpretResponse: true })
                .header("Authorization", this.auth)
                .get();
            this.inContact();
            return response;
        }
        catch (err) {
            this.requestFailed(err);
            return undefined;
        }
    }
    inContact() {
        if (this.lostReported) {
            console.info(this.socket.fullName + " is reachable again");
            this.lostReported = false;
        }
        if (!this._connected)
            this.connected = true;
    }
    requestFailed(err) {
        if (String(err).indexOf("Status 503") >= 0) {
            if (!this._connected)
                this.connected = true;
            if (this._active) {
                this._active = false;
                this.changed("active");
            }
            return;
        }
        if (!this.lostReported) {
            console.warn(this.socket.fullName + " can't control the speaker: " + err);
            this.lostReported = true;
        }
        this.needFullRead = true;
        this.groupRead = false;
        if (this._connected)
            this.connected = false;
    }
    roundLevel(db) {
        return Math.round(db * 10) / 10;
    }
    clampLevel(db) {
        return Math.min(kMaxLevel, Math.max(kMinLevel, db));
    }
    toBase64(str) {
        const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let result = "";
        let i = 0;
        while (i < str.length) {
            const c1 = str.charCodeAt(i++);
            const c2 = str.charCodeAt(i++);
            const c3 = str.charCodeAt(i++);
            const e1 = c1 >> 2;
            const e2 = ((c1 & 3) << 4) | (c2 >> 4);
            const e3 = isNaN(c2) ? 64 : ((c2 & 15) << 2) | (c3 >> 6);
            const e4 = isNaN(c2) || isNaN(c3) ? 64 : c3 & 63;
            result +=
                chars.charAt(e1) +
                    chars.charAt(e2) +
                    (e3 === 64 ? "=" : chars.charAt(e3)) +
                    (e4 === 64 ? "=" : chars.charAt(e4));
        }
        return result;
    }
};
exports.GenelecUnicast = GenelecUnicast;
__decorate([
    (0, Metadata_1.property)("Device connected status", true),
    __metadata("design:type", Boolean),
    __metadata("design:paramtypes", [Boolean])
], GenelecUnicast.prototype, "connected", null);
__decorate([
    (0, Metadata_1.property)("Mute the speaker"),
    __metadata("design:type", Boolean),
    __metadata("design:paramtypes", [Boolean])
], GenelecUnicast.prototype, "mute", null);
__decorate([
    (0, Metadata_1.property)("Power: true wakes the speaker, false puts it in standby. Turns true once the speaker reports ACTIVE, then all settings are re-read from it. Does not change mute"),
    __metadata("design:type", Boolean),
    __metadata("design:paramtypes", [Boolean])
], GenelecUnicast.prototype, "active", null);
__decorate([
    (0, Metadata_1.property)("Restart the speaker. Goes back to false after 5 s; the speaker is away for up to a minute"),
    __metadata("design:type", Boolean),
    __metadata("design:paramtypes", [Boolean])
], GenelecUnicast.prototype, "boot", null);
__decorate([
    (0, Metadata_1.property)("Volume in dB, -130 to 0. The exact value, for text readouts and tasks; bind sliders to volumeFader"),
    (0, Metadata_1.min)(kMinLevel),
    (0, Metadata_1.max)(kMaxLevel),
    __metadata("design:type", Number),
    __metadata("design:paramtypes", [Number])
], GenelecUnicast.prototype, "level", null);
__decorate([
    (0, Metadata_1.property)("Volume as a 0-1 slider position on a fader curve: 0.5 = -18 dB, 0.1 = -60 dB, 0 = -130 dB. Bind sliders here. Same setting as level"),
    (0, Metadata_1.min)(0),
    (0, Metadata_1.max)(1),
    __metadata("design:type", Number),
    __metadata("design:paramtypes", [Number])
], GenelecUnicast.prototype, "volumeFader", null);
__decorate([
    (0, Metadata_1.property)("Profile recalled now, 0 (default) to 5. Leaves the startup profile alone"),
    __metadata("design:type", Number),
    __metadata("design:paramtypes", [Number])
], GenelecUnicast.prototype, "profile", null);
__decorate([
    (0, Metadata_1.property)("Profile the speaker uses after a reboot, 0 (default) to 5. Setting it also recalls that profile now, as the API has no separate command"),
    __metadata("design:type", Number),
    __metadata("design:paramtypes", [Number])
], GenelecUnicast.prototype, "startupProfile", null);
__decorate([
    (0, Metadata_1.property)("Enable AoIP01 source"),
    __metadata("design:type", Boolean),
    __metadata("design:paramtypes", [Boolean])
], GenelecUnicast.prototype, "enableAoIP01", null);
__decorate([
    (0, Metadata_1.property)("Enable AoIP02 source"),
    __metadata("design:type", Boolean),
    __metadata("design:paramtypes", [Boolean])
], GenelecUnicast.prototype, "enableAoIP02", null);
__decorate([
    (0, Metadata_1.property)("Enable Analog source. A speaker without an analog input rejects it"),
    __metadata("design:type", Boolean),
    __metadata("design:paramtypes", [Boolean])
], GenelecUnicast.prototype, "enableAnalog", null);
__decorate([
    (0, Metadata_1.property)("The speaker's multicast group as ip:port, empty if it isn't in one", true),
    __metadata("design:type", String),
    __metadata("design:paramtypes", [])
], GenelecUnicast.prototype, "group", null);
__decorate([
    (0, Metadata_1.property)("Zone name", true),
    __metadata("design:type", String),
    __metadata("design:paramtypes", [String])
], GenelecUnicast.prototype, "zone", null);
__decorate([
    (0, Metadata_1.property)("Speaker AIOP fname", true),
    __metadata("design:type", String),
    __metadata("design:paramtypes", [String])
], GenelecUnicast.prototype, "aoipName", null);
exports.GenelecUnicast = GenelecUnicast = GenelecUnicast_1 = __decorate([
    (0, Metadata_1.driver)("NetworkTCP", { port: 9000 }),
    __metadata("design:paramtypes", [Object])
], GenelecUnicast);
