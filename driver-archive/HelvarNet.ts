/*	A basic HelvarNet driver mainly for recalling DALI scenes and the possibility to
	control devices individually or multiple devices comma separated. Used in Hultsfreds bibliotek.

	Created by: Jonas Hjalmarsson, 2019, https://jonashjalmarsson.se
	

	Version history:
	1.0   Initial release.
	1.0.1 Fixed "TooLongFrameException: frame length exceeds 256". HelvarNet messages
	      end with '#', not CR/LF, so incoming data was never split into frames. Now sets
	      '#' as receive framing and a larger max line length (before autoConnect), and
	      subscribes to incoming text so router error replies ('!...') get logged.
		  Mattias Andersson, 2026,  pixilab.se
	1.0.2 Command acks with error code 0 are no longer logged; devices auto-ack every
	      command even without A:1. Only '!' replies with a non-zero error code are logged.
		  Thanks to Mika Raunio for testing and reporting this issue.
 */

import { NetworkTCP } from "system/Network";
import { Driver } from "system_lib/Driver";
import { callable, property, driver, parameter } from "system_lib/Metadata";

@driver('NetworkTCP', { port: 50000 })
export class HelvarNet extends Driver<NetworkTCP> {

	public constructor(private socket: NetworkTCP) {
		super(socket);

		// HelvarNet messages are terminated by '#', not by CR/LF. Framing and max line
		// length must be set BEFORE autoConnect to take effect.
		socket.setReceiveFraming('#');
		socket.setMaxLineLength(1024);

		socket.subscribe('textReceived', (sender, message) => {
			// Command acks and errors both start with '!' and end with "=<code>"
			// ('#' framing is stripped). Code 0 is "Success": ignore those acks.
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

	@callable("Recall scene number on group")
	public recallScene(
		@parameter("Group to control") group: number,
		@parameter("Scene number to recall") scene: number,
		@parameter("Scene block", true) block?: number,
		@parameter("Transition time, in seconds", true) fadeTime?: number
	) {
		if (block === undefined)
			block = 1;
		const cmd = "V:1,C:11,G:" + group
			+ ",B:" + block
			+ ",S:" + scene
			+ fadeParam(fadeTime);
		this.sendCmd(cmd);
	}

	@callable("Adjust curr scene of group up or down")
	public sceneAbsAdjust(
		@parameter("Proportion, -1..1") proportion: number,
		@parameter("Group to control, 1..16383") group: number,
		@parameter("Transition time, in seconds", true) fadeTime?: number
	) {
		const propStr = Math.round(proportion * 100).toString();
		const cmd = "V:1,C:15,P:" + propStr
			+ ",G:" + group
			+ fadeParam(fadeTime);
		this.sendCmd(cmd);
	}

	@callable("Adjust curr scene of group up or down incrementally")
	public sceneRelAdjust(
		@parameter("Proportion, -1..1") proportion: number,
		@parameter("Group to control, 1..16383") group: number,
		@parameter("Transition time, in seconds", true) fadeTime?: number
	) {
		const propStr = Math.round(proportion * 100).toString();
		const cmd = "V:1,C:17,P:" + propStr
			+ ",G:" + group
			+ fadeParam(fadeTime);
		this.sendCmd(cmd);
	}

	@property("Apply brightness level to a single device or devices")
	@callable("Apply brightness level to a single device or devices")
	public levelToDevice(
		@parameter("Brightness, 0..1") level: number,
		@parameter("Target device or devices, as '1.2.3.4,1.2.3.5,...'") address: string,
		@parameter("Transition time, in seconds", true) fadeTime?: number

	) {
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
		})
	}

	@property("Apply brightness level to one or more groups of devices")
	@callable("Apply brightness level to one or more groups of devices")
	public levelToGroup(
		@parameter("Brightness, 0..1") level: number,
		@parameter("Target group or groups, as '1234,1234,...'") address: string,
		@parameter("Transition time, in seconds", true) fadeTime?: number

	) {
		const addressArray = address.split(",");
		const levelStr = Math.round(level * 100).toString();
		const t = this;
		addressArray.forEach(function (item) {
			item = item.trim();
			if (item) {
				const cmd = "V:1,C:13,L:" + levelStr + ",G:" + item + fadeParam(fadeTime);
				t.sendCmd(cmd);
			}
		})
	}

	/**
	 * Frame the command with leading > and trailing #.
	 */
	private sendCmd(cmd: string) {
		cmd = '>' + cmd + '#';
		// console.warn("DALI", cmd);
		this.socket.sendText(cmd, null);
	}
}

/**
 * Convert a fade time in seconds to a centisecond string prefixed by ",F:"
 * ready to be appended to a command.
 */
function fadeParam(timeInSeconds: number): string {
	if (timeInSeconds === undefined)
		timeInSeconds = 0;
	return ",F:" + Math.round(timeInSeconds * 100).toString();
}
