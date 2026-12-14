/**
 * GenelecMulticast 1.0.0
 *
 * Driver for the multicast half of the Genelec Smart IP API (Smart IP API v1 rev 0.8.4,
 * sections 5 and 6). One Network Device controls every Smart IP loudspeaker that has joined
 * a multicast group, with one UDP datagram per command: volume level, mute, profile and
 * power. Needs loudspeaker firmware 1.3.25 or later.
 *
 * Created 2026 by Mattias Andersson using Pixilab Blocks AI workflows.
 * Copyright (c) PIXILAB Technologies AB, Sweden (http://pixilab.se). All Rights Reserved.
 *
 *
 * Setting up the Network Device
 * -----------------------------
 * Make it a UDP device. Its address is the group's multicast IP (224.0.0.0 - 239.255.255.255)
 * and its port is the group's multicast port. Both are set per loudspeaker in Smart IP
 * Manager. They are volIp and volPort in GET /public/v1/network/ipv4, and mcastport in the
 * loudspeaker's mDNS record (_smart_ip._tcp). A loudspeaker with volIp 0.0.0.0 ignores
 * multicast. Use one Network Device per group.
 *
 * No feedback
 * -----------
 * The multicast API is one-way. Loudspeakers never answer, so each property shows the value
 * this driver last sent, not what any loudspeaker is doing. A loudspeaker that was off or
 * booting when a command went out has missed it; set the property again to resend. Every
 * set sends, even when the value is unchanged. To read a loudspeaker's actual state, point
 * the GenelecUnicast driver at that loudspeaker.
 *
 * Connected
 * ---------
 * connected is true while the device is enabled in Blocks, meaning "sending"; multicast
 * can't confirm that any loudspeaker received anything. While the device is disabled,
 * connected is false, nothing is sent and property sets are ignored.
 *
 * Level and volumeFader
 * ---------------------
 * level is the dB value the loudspeakers get. volumeFader is the same setting as a 0 to 1
 * slider position on a fader curve, dB = 60 x log10(volumeFader), which puts about 90% of a
 * slider's travel into the audible 0 to -60 dB, with the finest steps near the top. Bind
 * sliders to volumeFader and dB readouts to level.
 *
 * Profiles
 * --------
 * recallProfile(profile, alsoStartup) recalls a profile on the whole group, and the
 * profile property shows what it last sent. It's a callable rather than a settable
 * property because of alsoStartup: multicast has no startup flag - spec 6.3 is a bare
 * profile number - so keeping the profile for the next boot is done for each loudspeaker
 * by the GenelecUnicast devices addressing this group. Loudspeakers without such a
 * device are still recalled, but keep their old startup profile. Profiles hold acoustic
 * and input settings, not the volume level, and are stored with Smart IP Manager.
 *
 * Power
 * -----
 * standby and boot are separate momentary properties, so a button can bind to either and
 * BOOT never sits one tap away from standby: it RESTARTS every loudspeaker, silencing the
 * group for up to a minute. Setting one true sends its command and holds it true for five
 * seconds before falling back by itself - a lit button is the only feedback multicast can
 * give. lastPowerSent names whichever went out last: what was asked for, not what any
 * loudspeaker did, and empty until something is sent.
 *
 * STANDBY is the only power state multicast can set. `state: ACTIVE` is ignored (measured
 * on a 4420, firmware 1.4.9), so waking a group without a restart takes unicast, one
 * loudspeaker at a time. Power never changes mute, and mute survives standby.
 * Commands sent while a loudspeaker is in standby are lost: over unicast it rejects them
 * with 503, and they are not applied when it wakes.
 *
 * Message rate
 * ------------
 * Every loudspeaker in the group receives every datagram, and the spec asks for a low
 * message rate. After a datagram goes out, further datagrams wait kMinSendInterval, and
 * values of the same command that arrive meanwhile collapse into the latest. A dragged
 * slider thus sends at most ten levels a second, while a mute set during the drag is
 * still sent, at most kMinSendInterval late.
 *
 * @version 1.0.0
 *
 * Version history
 * 1.0.0  2026-09-22  First version. Companion to GenelecUnicast 2.0.0, which reads
 *                    back the state this driver can only send.
 */

import {Network, NetworkUDP} from "system/Network";
import {Driver} from "system_lib/Driver";
import {callable, driver, max, min, parameter, property} from "system_lib/Metadata";

/*	Spec 6.1 says the multicast level range is -130 to 0, and Smart IP Manager's own UI
	stops at -130 too. The firmware actually takes -200 on both transports (measured on a
	4420, fw 1.4.9), but that is silence either way, so both drivers stop where Genelec's
	UI does.
 */
const kMinLevel = -130;
const kMaxLevel = 0;
const kVolumeCurve = 60;		// dB = kVolumeCurve x log10(volumeFader), the cubic fader law
const kMaxProfile = 5;			// 0 is the flat default; 1-5 are set up in Smart IP Manager
const kUnicastDriver = "GenelecUnicast";	// Stores a startup profile, which multicast can't
const kMinSendInterval = 100;	// mS between rounds of datagrams
const kPowerHoldMs = 5000;		// A power button stays lit this long, the only feedback there is

@driver('NetworkUDP', { port: 49152 })
export class GenelecMulticast extends Driver<NetworkUDP> {
	// Last values sent. Level starts at the quiet end so a first nudge of a slider is not loud
	private mLevel = kMinLevel;
	private mMute = false;
	private mProfile = 0;
	private mStandby = false;	// Held true for kPowerHoldMs after sending STANDBY
	private mBoot = false;		// ...and likewise for BOOT
	private mLastPowerSent = "";

	private mPending: { [command: string]: string } = {};	// Datagram per command, awaiting its turn
	private mPacer?: CancelablePromise<void>;	// Holds off the next datagrams while running
	private mPowerHold?: CancelablePromise<void>;	// Releases standby/boot again
	private mDiscarded = false;

	public constructor(private socket: NetworkUDP) {
		super(socket);
		socket.subscribe('finish', () => this.discard());
		if (socket.enabled) {
			this.infoMsg("Multicast to", socket.address + ":" + socket.port);
			if (!GenelecMulticast.isMulticast(socket.address))
				this.warnMsg("Address", socket.address, "is not a multicast group (224.0.0.0 - 239.255.255.255)");
		}
	}

	/*	UDP has no connection, so the inherited connected is always false. Report enabled
		instead, which is also the one condition under which anything is sent.
	 */
	@property("Enabled and sending. Multicast can't confirm the loudspeakers received anything", true)
	public get connected(): boolean {
		return this.socket.enabled && !this.mDiscarded;
	}

	/*	The group address and port, published because the driver hides the socket's own.
		GenelecUnicast finds its speaker's group device by these, to re-read the
		speaker as soon as this device sends it something.
	 */
	@property("Multicast group address", true)
	public get groupAddress(): string {
		return this.socket.address;
	}

	@property("Multicast group port", true)
	public get groupPort(): number {
		return this.socket.port;
	}

	@property("Volume in dB, -130 to 0. The exact value, for text readouts and tasks; bind sliders to volumeFader. Last sent, not read back")
	@min(kMinLevel) @max(kMaxLevel)
	public get level(): number {
		return this.mLevel;
	}
	public set level(dB: number) {
		if (this.setLevel(dB))
			this.changed('volumeFader');
	}

	@property("Volume as a 0-1 slider position on a fader curve: 0.5 = -18 dB, 0.1 = -60 dB, 0 = -130 dB. Bind sliders here. Same setting as level. Last sent, not read back")
	@min(0) @max(1)
	public get volumeFader(): number {
		// The curve only reaches kMinLevel at 0.0068, so the bottom of the range reads as 0
		return this.mLevel <= kMinLevel ? 0 : Math.pow(10, this.mLevel / kVolumeCurve);
	}
	public set volumeFader(fader: number) {
		// Checked here too: NaN would fail fader > 0 below and send kMinLevel
		if (isNaN(fader)) {
			this.warnMsg("Ignored volumeFader", String(fader));
			return;
		}
		const dB = fader > 0 ? kVolumeCurve * Math.log(fader) / Math.LN10 : kMinLevel;
		if (this.setLevel(dB))
			this.changed('level');
	}

	@property("Mute. The value last sent, not read back")
	public get mute(): boolean {
		return this.mMute;
	}
	public set mute(mute: boolean) {
		if (this.send('mute', mute))
			this.mMute = mute;
	}

	/*	Read-only: recalling a profile is the callable below, since it can also store the
		profile for the next boot. GenelecUnicast devices follow this property, and
		re-read their speaker when it changes.
	 */
	@property("Profile last sent, 0 (flat default) to 5. Recall one with recallProfile", true)
	public get profile(): number {
		return this.mProfile;
	}

	/*	Multicast cannot store a startup profile - spec 6.3 is a bare profile number - so
		that half goes through the GenelecUnicast devices addressing this group,
		which write it over each speaker's own HTTP connection.
	 */
	@callable("Recall a profile on every loudspeaker in the group")
	public recallProfile(
		@parameter("Profile to recall, 0 (flat default) to 5") profile: number,
		@parameter("Also keep it as the profile used after a reboot", true) alsoStartup?: boolean,
	): void {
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

	/*	Ask every unicast device whose speaker is in this group to keep the profile for the
		next boot. A speaker with no unicast device in Blocks keeps its old startup profile.
	 */
	private storeAsStartup(id: number) {
		const group = this.socket.address + ":" + this.socket.port;
		let found = 0;
		for (const name in Network) {
			const device: any = Network[name];
			if (device.driverName === kUnicastDriver && device.group === group) {
				const speaker = this.getProperty<number>("Network." + name + ".startupProfile");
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

	/*	Two momentary properties rather than one power toggle: BOOT restarts every
		loudspeaker, so it must not sit one tap away from standby. Each is a property, so a
		button can bind to it, and stays true for kPowerHoldMs before falling back by
		itself - multicast never answers, so a lit button is the only feedback there is.
	 */
	@property("Send STANDBY to the whole group. Goes back to false after 5 s")
	public get standby(): boolean {
		return this.mStandby;
	}
	public set standby(on: boolean) {
		this.sendPower(on, 'STANDBY');
	}

	@property("Send BOOT to the whole group, which RESTARTS every loudspeaker. Goes back to false after 5 s")
	public get boot(): boolean {
		return this.mBoot;
	}
	public set boot(on: boolean) {
		this.sendPower(on, 'BOOT');
	}

	/*	The last power command sent. Multicast has no feedback, so this is what was asked
		for, not what any loudspeaker did - and nothing at all if none was sent since this
		driver started.
	 */
	@property("Last power command sent, STANDBY or BOOT. What was asked for, not read back", true)
	public get lastPowerSent(): string {
		return this.mLastPowerSent;
	}

	private sendPower(on: boolean, state: string) {
		this.releasePower();	// Only ever one of the two held, and a repeat restarts the hold
		if (!on)				// Released by hand, or by the hold running out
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

	/*	Both buttons back to false, and any hold cancelled */
	private releasePower() {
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

	public isOfTypeName(name: string): this | null {
		return name === "GenelecMulticast" ? this : null;
	}

	/**	Clamp dB to the multicast range, round it to 0.1 dB, the loudspeaker's resolution, and
		send it. Returns true if sent, which is also the only time level takes the new value.
	 */
	private setLevel(dB: number): boolean {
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

	public discard() {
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

	/**	Queue the command {"mcast":{"ver":1,<command>:<value>}}, replacing any unsent value of
		the same command, and send it right away unless the pacer is holding datagrams back.
		Returns false, queuing nothing, unless connected (enabled and not discarded).
	 */
	private send(command: string, value: number | boolean | string): boolean {
		if (!this.connected)
			return false;
		const body: any = { ver: 1 };
		body[command] = value;
		this.mPending[command] = JSON.stringify({ mcast: body });
		if (!this.mPacer)
			this.sendPending();
		return true;
	}

	/**	Send one datagram per pending command, then hold off further datagrams for
		kMinSendInterval. The pacer stops once a round finds nothing to send.
	 */
	private sendPending() {
		if (!this.connected) {	// Disabled or discarded while datagrams were held back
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

	private static isMulticast(address: string): boolean {
		const firstOctet = parseInt(address.split('.')[0], 10);
		return firstOctet >= 224 && firstOctet <= 239;
	}

	private infoMsg(...messages: string[]) {
		messages.unshift(this.socket.fullName);
		console.info(messages.join(' '));
	}

	private warnMsg(...messages: string[]) {
		messages.unshift(this.socket.fullName);
		console.warn(messages.join(' '));
	}
}
