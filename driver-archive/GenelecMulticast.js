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
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
var GenelecMulticast_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.GenelecMulticast = void 0;
const Network_1 = require("system/Network");
const Driver_1 = require("system_lib/Driver");
const Metadata_1 = require("system_lib/Metadata");
const kMinLevel = -130;
const kMaxLevel = 0;
const kVolumeCurve = 60;
const kMaxProfile = 5;
const kUnicastDriver = "GenelecUnicast";
const kMinSendInterval = 100;
const kPowerHoldMs = 5000;
let GenelecMulticast = GenelecMulticast_1 = class GenelecMulticast extends Driver_1.Driver {
    socket;
    mLevel = kMinLevel;
    mMute = false;
    mProfile = 0;
    mStandby = false;
    mBoot = false;
    mLastPowerSent = "";
    mPending = {};
    mPacer;
    mPowerHold;
    mDiscarded = false;
    constructor(socket) {
        super(socket);
        this.socket = socket;
        socket.subscribe('finish', () => this.discard());
        if (socket.enabled) {
            this.infoMsg("Multicast to", socket.address + ":" + socket.port);
            if (!GenelecMulticast_1.isMulticast(socket.address))
                this.warnMsg("Address", socket.address, "is not a multicast group (224.0.0.0 - 239.255.255.255)");
        }
    }
    get connected() {
        return this.socket.enabled && !this.mDiscarded;
    }
    get groupAddress() {
        return this.socket.address;
    }
    get groupPort() {
        return this.socket.port;
    }
    get level() {
        return this.mLevel;
    }
    set level(dB) {
        if (this.setLevel(dB))
            this.changed('volumeFader');
    }
    get volumeFader() {
        return this.mLevel <= kMinLevel ? 0 : Math.pow(10, this.mLevel / kVolumeCurve);
    }
    set volumeFader(fader) {
        if (isNaN(fader)) {
            this.warnMsg("Ignored volumeFader", String(fader));
            return;
        }
        const dB = fader > 0 ? kVolumeCurve * Math.log(fader) / Math.LN10 : kMinLevel;
        if (this.setLevel(dB))
            this.changed('level');
    }
    get mute() {
        return this.mMute;
    }
    set mute(mute) {
        if (this.send('mute', mute))
            this.mMute = mute;
    }
    get profile() {
        return this.mProfile;
    }
    recallProfile(profile, alsoStartup) {
        const id = Math.round(profile);
        if (!(id >= 0 && id <= kMaxProfile)) {
            this.warnMsg("Ignored profile", String(profile));
            return;
        }
        if (this.send('profile', id)) {
            this.mProfile = id;
            this.changed('profile');
        }
        if (alsoStartup)
            this.storeAsStartup(id);
    }
    storeAsStartup(id) {
        const group = this.socket.address + ":" + this.socket.port;
        let found = 0;
        for (const name in Network_1.Network) {
            const device = Network_1.Network[name];
            if (device.driverName === kUnicastDriver && device.group === group) {
                const speaker = this.getProperty("Network." + name + ".startupProfile");
                speaker.value = id;
                speaker.close();
                found++;
            }
        }
        if (found)
            this.infoMsg("Profile", String(id), "stored as startup profile on", String(found), "loudspeaker(s)");
        else
            this.warnMsg("Profile " + id + " recalled, but no " + kUnicastDriver +
                " device addresses this group, so no loudspeaker kept it for the next boot");
    }
    get standby() {
        return this.mStandby;
    }
    set standby(on) {
        this.sendPower(on, 'STANDBY');
    }
    get boot() {
        return this.mBoot;
    }
    set boot(on) {
        this.sendPower(on, 'BOOT');
    }
    get lastPowerSent() {
        return this.mLastPowerSent;
    }
    sendPower(on, state) {
        this.releasePower();
        if (!on)
            return;
        if (!this.send('state', state))
            return;
        if (state === 'BOOT')
            this.mBoot = true;
        else
            this.mStandby = true;
        this.mLastPowerSent = state;
        this.changed('lastPowerSent');
        this.mPowerHold = wait(kPowerHoldMs);
        this.mPowerHold.then(() => {
            this.mPowerHold = undefined;
            if (!this.mDiscarded)
                this.releasePower();
        });
    }
    releasePower() {
        if (this.mPowerHold) {
            this.mPowerHold.cancel();
            this.mPowerHold = undefined;
        }
        if (this.mStandby) {
            this.mStandby = false;
            this.changed('standby');
        }
        if (this.mBoot) {
            this.mBoot = false;
            this.changed('boot');
        }
    }
    isOfTypeName(name) {
        return name === "GenelecMulticast" ? this : null;
    }
    setLevel(dB) {
        if (isNaN(dB)) {
            this.warnMsg("Ignored level", String(dB));
            return false;
        }
        const level = Math.round(Math.min(kMaxLevel, Math.max(kMinLevel, dB)) * 10) / 10;
        if (!this.send('level', level))
            return false;
        this.mLevel = level;
        return true;
    }
    discard() {
        this.mDiscarded = true;
        if (this.mPacer) {
            this.mPacer.cancel();
            this.mPacer = undefined;
        }
        if (this.mPowerHold) {
            this.mPowerHold.cancel();
            this.mPowerHold = undefined;
        }
        this.mPending = {};
    }
    send(command, value) {
        if (!this.connected)
            return false;
        const body = { ver: 1 };
        body[command] = value;
        this.mPending[command] = JSON.stringify({ mcast: body });
        if (!this.mPacer)
            this.sendPending();
        return true;
    }
    sendPending() {
        if (!this.connected) {
            this.mPending = {};
            return;
        }
        let sent = false;
        for (const command in this.mPending) {
            this.socket.sendText(this.mPending[command]);
            sent = true;
        }
        this.mPending = {};
        if (sent) {
            this.mPacer = wait(kMinSendInterval);
            this.mPacer.then(() => {
                this.mPacer = undefined;
                if (!this.mDiscarded)
                    this.sendPending();
            });
        }
    }
    static isMulticast(address) {
        const firstOctet = parseInt(address.split('.')[0], 10);
        return firstOctet >= 224 && firstOctet <= 239;
    }
    infoMsg(...messages) {
        messages.unshift(this.socket.fullName);
        console.info(messages.join(' '));
    }
    warnMsg(...messages) {
        messages.unshift(this.socket.fullName);
        console.warn(messages.join(' '));
    }
};
exports.GenelecMulticast = GenelecMulticast;
__decorate([
    (0, Metadata_1.property)("Enabled and sending. Multicast can't confirm the loudspeakers received anything", true),
    __metadata("design:type", Boolean),
    __metadata("design:paramtypes", [])
], GenelecMulticast.prototype, "connected", null);
__decorate([
    (0, Metadata_1.property)("Multicast group address", true),
    __metadata("design:type", String),
    __metadata("design:paramtypes", [])
], GenelecMulticast.prototype, "groupAddress", null);
__decorate([
    (0, Metadata_1.property)("Multicast group port", true),
    __metadata("design:type", Number),
    __metadata("design:paramtypes", [])
], GenelecMulticast.prototype, "groupPort", null);
__decorate([
    (0, Metadata_1.property)("Volume in dB, -130 to 0. The exact value, for text readouts and tasks; bind sliders to volumeFader. Last sent, not read back"),
    (0, Metadata_1.min)(kMinLevel),
    (0, Metadata_1.max)(kMaxLevel),
    __metadata("design:type", Number),
    __metadata("design:paramtypes", [Number])
], GenelecMulticast.prototype, "level", null);
__decorate([
    (0, Metadata_1.property)("Volume as a 0-1 slider position on a fader curve: 0.5 = -18 dB, 0.1 = -60 dB, 0 = -130 dB. Bind sliders here. Same setting as level. Last sent, not read back"),
    (0, Metadata_1.min)(0),
    (0, Metadata_1.max)(1),
    __metadata("design:type", Number),
    __metadata("design:paramtypes", [Number])
], GenelecMulticast.prototype, "volumeFader", null);
__decorate([
    (0, Metadata_1.property)("Mute. The value last sent, not read back"),
    __metadata("design:type", Boolean),
    __metadata("design:paramtypes", [Boolean])
], GenelecMulticast.prototype, "mute", null);
__decorate([
    (0, Metadata_1.property)("Profile last sent, 0 (flat default) to 5. Recall one with recallProfile", true),
    __metadata("design:type", Number),
    __metadata("design:paramtypes", [])
], GenelecMulticast.prototype, "profile", null);
__decorate([
    (0, Metadata_1.callable)("Recall a profile on every loudspeaker in the group"),
    __param(0, (0, Metadata_1.parameter)("Profile to recall, 0 (flat default) to 5")),
    __param(1, (0, Metadata_1.parameter)("Also keep it as the profile used after a reboot", true)),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Number, Boolean]),
    __metadata("design:returntype", void 0)
], GenelecMulticast.prototype, "recallProfile", null);
__decorate([
    (0, Metadata_1.property)("Send STANDBY to the whole group. Goes back to false after 5 s"),
    __metadata("design:type", Boolean),
    __metadata("design:paramtypes", [Boolean])
], GenelecMulticast.prototype, "standby", null);
__decorate([
    (0, Metadata_1.property)("Send BOOT to the whole group, which RESTARTS every loudspeaker. Goes back to false after 5 s"),
    __metadata("design:type", Boolean),
    __metadata("design:paramtypes", [Boolean])
], GenelecMulticast.prototype, "boot", null);
__decorate([
    (0, Metadata_1.property)("Last power command sent, STANDBY or BOOT. What was asked for, not read back", true),
    __metadata("design:type", String),
    __metadata("design:paramtypes", [])
], GenelecMulticast.prototype, "lastPowerSent", null);
exports.GenelecMulticast = GenelecMulticast = GenelecMulticast_1 = __decorate([
    (0, Metadata_1.driver)('NetworkUDP', { port: 49152 }),
    __metadata("design:paramtypes", [Object])
], GenelecMulticast);
