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
Object.defineProperty(exports, "__esModule", { value: true });
exports.HelvarNet = void 0;
const Driver_1 = require("system_lib/Driver");
const Metadata_1 = require("system_lib/Metadata");
let HelvarNet = class HelvarNet extends Driver_1.Driver {
    socket;
    constructor(socket) {
        super(socket);
        this.socket = socket;
        socket.setReceiveFraming('#');
        socket.setMaxLineLength(1024);
        socket.subscribe('textReceived', (sender, message) => {
            const text = message.text;
            if (text.charAt(0) !== '!')
                return;
            const eq = text.lastIndexOf('=');
            const code = eq >= 0 ? parseInt(text.substring(eq + 1), 10) : NaN;
            if (code !== 0)
                console.warn("HelvarNet error reply, code " + code + ": " + text);
        });
        socket.autoConnect();
    }
    recallScene(group, scene, block, fadeTime) {
        if (block === undefined)
            block = 1;
        const cmd = "V:1,C:11,G:" + group
            + ",B:" + block
            + ",S:" + scene
            + fadeParam(fadeTime);
        this.sendCmd(cmd);
    }
    sceneAbsAdjust(proportion, group, fadeTime) {
        const propStr = Math.round(proportion * 100).toString();
        const cmd = "V:1,C:15,P:" + propStr
            + ",G:" + group
            + fadeParam(fadeTime);
        this.sendCmd(cmd);
    }
    sceneRelAdjust(proportion, group, fadeTime) {
        const propStr = Math.round(proportion * 100).toString();
        const cmd = "V:1,C:17,P:" + propStr
            + ",G:" + group
            + fadeParam(fadeTime);
        this.sendCmd(cmd);
    }
    levelToDevice(level, address, fadeTime) {
        const addressArray = address.split(",");
        const levelStr = Math.round(level * 100).toString();
        const t = this;
        addressArray.forEach(function (item) {
            item = item.trim();
            console.log("item ", item);
            if (item) {
                const cmd = "V:1,C:14,L:" + levelStr + ",@" + item + fadeParam(fadeTime);
                t.sendCmd(cmd);
            }
        });
    }
    levelToGroup(level, address, fadeTime) {
        const addressArray = address.split(",");
        const levelStr = Math.round(level * 100).toString();
        const t = this;
        addressArray.forEach(function (item) {
            item = item.trim();
            if (item) {
                const cmd = "V:1,C:13,L:" + levelStr + ",G:" + item + fadeParam(fadeTime);
                t.sendCmd(cmd);
            }
        });
    }
    sendCmd(cmd) {
        cmd = '>' + cmd + '#';
        this.socket.sendText(cmd, null);
    }
};
exports.HelvarNet = HelvarNet;
__decorate([
    (0, Metadata_1.callable)("Recall scene number on group"),
    __param(0, (0, Metadata_1.parameter)("Group to control")),
    __param(1, (0, Metadata_1.parameter)("Scene number to recall")),
    __param(2, (0, Metadata_1.parameter)("Scene block", true)),
    __param(3, (0, Metadata_1.parameter)("Transition time, in seconds", true)),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Number, Number, Number, Number]),
    __metadata("design:returntype", void 0)
], HelvarNet.prototype, "recallScene", null);
__decorate([
    (0, Metadata_1.callable)("Adjust curr scene of group up or down"),
    __param(0, (0, Metadata_1.parameter)("Proportion, -1..1")),
    __param(1, (0, Metadata_1.parameter)("Group to control, 1..16383")),
    __param(2, (0, Metadata_1.parameter)("Transition time, in seconds", true)),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Number, Number, Number]),
    __metadata("design:returntype", void 0)
], HelvarNet.prototype, "sceneAbsAdjust", null);
__decorate([
    (0, Metadata_1.callable)("Adjust curr scene of group up or down incrementally"),
    __param(0, (0, Metadata_1.parameter)("Proportion, -1..1")),
    __param(1, (0, Metadata_1.parameter)("Group to control, 1..16383")),
    __param(2, (0, Metadata_1.parameter)("Transition time, in seconds", true)),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Number, Number, Number]),
    __metadata("design:returntype", void 0)
], HelvarNet.prototype, "sceneRelAdjust", null);
__decorate([
    (0, Metadata_1.property)("Apply brightness level to a single device or devices"),
    (0, Metadata_1.callable)("Apply brightness level to a single device or devices"),
    __param(0, (0, Metadata_1.parameter)("Brightness, 0..1")),
    __param(1, (0, Metadata_1.parameter)("Target device or devices, as '1.2.3.4,1.2.3.5,...'")),
    __param(2, (0, Metadata_1.parameter)("Transition time, in seconds", true)),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Number, String, Number]),
    __metadata("design:returntype", void 0)
], HelvarNet.prototype, "levelToDevice", null);
__decorate([
    (0, Metadata_1.property)("Apply brightness level to one or more groups of devices"),
    (0, Metadata_1.callable)("Apply brightness level to one or more groups of devices"),
    __param(0, (0, Metadata_1.parameter)("Brightness, 0..1")),
    __param(1, (0, Metadata_1.parameter)("Target group or groups, as '1234,1234,...'")),
    __param(2, (0, Metadata_1.parameter)("Transition time, in seconds", true)),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Number, String, Number]),
    __metadata("design:returntype", void 0)
], HelvarNet.prototype, "levelToGroup", null);
exports.HelvarNet = HelvarNet = __decorate([
    (0, Metadata_1.driver)('NetworkTCP', { port: 50000 }),
    __metadata("design:paramtypes", [Object])
], HelvarNet);
function fadeParam(timeInSeconds) {
    if (timeInSeconds === undefined)
        timeInSeconds = 0;
    return ",F:" + Math.round(timeInSeconds * 100).toString();
}
