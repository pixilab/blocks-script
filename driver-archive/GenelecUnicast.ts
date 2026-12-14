/**
 * GenelecUnicast 2.0.0
 *
 * Driver to control one Genelec Smart IP speaker over the unicast HTTP API (api v1).
 * To control a whole multicast group at once, use GenelecMulticast driver instead.
 *
 * Created 2026 by Mattias Andersson using Pixilab Blocks AI workflows.
 * Copyright (c) PIXILAB Technologies AB, Sweden (http://pixilab.se). All Rights Reserved.
 *
 * ISS sleep is treated like standby: the speaker shows as not active and rejects commands until woken with active.
 * Setting the sleep delay to 0 in Smart IP Manager avoids this.
 * Profiles are two properties: profile recalls one now and leaves the startup profile
 * alone, while startupProfile sets the one the speaker uses after a reboot. Setting
 * startupProfile also recalls that profile, as PUT /profile/restore is the only command
 * and always recalls. Profiles hold acoustic and input settings, not the volume level, and
 * are stored with Smart IP Manager.
 *
 * Driver options: the speaker's credentials as user:password (default admin:admin), or
 * JSON, e.g. {"auth": "admin:admin", "pollSec": 30, "followMulticast": true}.
 * - pollSec is how often power, level, mute and profile are polled, default 10. 0 turns
 *   routine polling off: changes made elsewhere then go unseen, and the speaker is only
 *   checked, every 30 s, while contact is lost or it hasn't been fully read yet (e.g.
 *   asleep at startup).
 * - followMulticast, default false, see below.
 *
 * Following multicast, off unless followMulticast is true: the driver reads the speaker's
 * multicast group (volIp and volPort, set in Smart IP Manager) and follows every
 * GenelecMulticast device addressing that group. A level, mute or profile sent through such a device shows here at once,
 * without a request (not while the speaker is asleep, as it rejects commands then). Once
 * the group has been quiet for 0.5 s, one read of what changed confirms it: the group
 * device only knows what it sent, and a datagram can be lost. So a slider drag costs one
 * request per speaker, after the drag. Power isn't mirrored, as BOOT restarts the speaker;
 * it's read. Group devices added later are found at the next read.
 *
 * The speaker is the authority. Its settings are read at startup and polled (power, level,
 * mute and profile), so changes made elsewhere, e.g. over multicast or in Smart IP
 * Manager, show up within a poll. Inputs are read too at startup, after this
 * driver wakes the speaker, when contact is regained and after a rejected command; zone and
 * AoIP name once, as they never change. A sleeping speaker (STANDBY or ISS sleep) answers
 * audio requests with 503, which marks it as not active rather than disconnected.
 *
 * Commands go out one at a time, at most one per 100 ms, and a newer value of a command
 * replaces one not yet sent, so a dragged slider can't pile up requests against the
 * speaker's limit of four connections. Properties change at once; one the speaker rejects
 * goes back to its last known value.
 *
 * Volume is published twice, as one setting:
 * - level: dB, -130 to 0 in 0.1 dB steps. The exact value, for text readouts and tasks.
 * - volumeFader: 0 to 1 on a fader curve, dB = 60 x log10(volumeFader), which puts about 90%
 *   of a slider's travel into the audible 0 to -60 dB. Bind sliders here.
 *
 * @version 2.0.0
 *
 * Version history
 * 2.0.0  2026-10-29  Renamed from GenelecSmartIP. BREAKING: the 0-1 volume property, which
 *                    mapped linearly onto -200 to 0 dB, is replaced by level (dB) and
 *                    volumeFader (0-1 on a fader curve). Rebind sliders to volumeFader.
 *                    Setting active = true no longer unmutes; mute survives standby, and
 *                    the unmute used to reach the still-sleeping speaker and fail.
 *                    Fixed: a speaker offline at startup stayed dead; settings went stale
 *                    and commands matching the stale value were dropped; inputs AoIP01/02
 *                    were never read back, so toggling one input dropped the others;
 *                    overlapping requests; values shown although the speaker rejected
 *                    them; profiles above 5 recalled profile 5.
 *                    Driver options may be JSON, adding pollSec and followMulticast;
 *                    plain user:password still works. With followMulticast true (off by
 *                    default), follows GenelecMulticast devices addressing the
 *                    speaker's group, mirroring what they send and confirming it with
 *                    one read once they're quiet.
 *                    BREAKING: profile no longer makes itself the startup profile, which
 *                    silently replaced one set in Smart IP Manager. Use startupProfile.
 *                    level now stops at -130 dB, where Smart IP Manager's own UI stops and
 *                    where GenelecMulticast stops. The firmware takes -200, but
 *                    everything below about -60 dB is silence anyway.
 *                    Added boot, a momentary property that restarts the speaker, and
 *                    startupProfile. active still toggles ACTIVE/STANDBY and is read back.
 * 1.01               Last version named GenelecSmartIP.
 */

import { Network, NetworkTCP } from "system/Network";
import { SimpleHTTP } from "system/SimpleHTTP";
import { Driver } from "system_lib/Driver";
import { driver, min, max, property } from "system_lib/Metadata";

const kMinLevel = -130; // dB, as far down as Smart IP Manager's own UI goes
const kMaxLevel = 0;
const kVolumeCurve = 60; // dB = kVolumeCurve x log10(volumeFader), the cubic fader law
const kMaxProfile = 5;
const kPollMs = 10000; // Default between routine reads of power, level, mute and profile
const kRetryMs = 30000; // With polling off, between checks while contact is lost
const kMinSendIntervalMs = 100; // Between commands, so a dragged slider sends at most 10/s
const kWakePollMs = 200; // Between power state reads while waking; a 4420 wakes in 0.3 s
const kWakeTimeoutMs = 10000; // Give up waiting for ACTIVE after this
const kSettleMs = 500; // Group device quiet this long before a confirming read
const kBootHoldMs = 5000; // A boot stays true this long, so a button shows it happened
const kMulticastDriver = "GenelecMulticast";
const kFollowedProps = ["level", "mute", "profile", "standby", "boot"]; // On the group device

@driver("NetworkTCP", { port: 9000 })
export class GenelecUnicast extends Driver<NetworkTCP> {
  private _mute: boolean = false;
  private _level: number = kMinLevel;
  private _profile: number = 0;
  private _startupProfile: number = 0;
  private _connected: boolean = false;
  private _zone: string = "";
  private _active: boolean = false;
  private _boot: boolean = false; // True for kBootHoldMs after a restart was sent
  private _aoipName: string = "";
  private _enableAoIP01: boolean = false;
  private _enableAoIP02: boolean = false;
  private _enableAnalog: boolean = false;
  private auth: string;

  // Last values the speaker reported or accepted, shown again if it rejects a command
  private known = {
    level: kMinLevel,
    mute: false,
    profile: 0,
    startupProfile: 0,
    aoip01: false,
    aoip02: false,
    analog: false,
  };

  // Commands not yet sent, by endpoint. The latest set of a command replaces an unsent one
  private pending: { [endPoint: string]: Command } = {};
  private sending = false; // drain() is sending pending commands
  private pollMs = kPollMs; // 0 = routine polling off (pollSec option)
  private poller?: CancelablePromise<void>;
  private refreshing = false;
  private refreshAgain = false; // A refresh was asked for while one was running
  private needFullRead = true; // Read inputs too, retrying until it succeeds
  private staticRead = false; // Zone and AoIP name, which never change, have been read
  private waking = false; // awaitActive() is waiting for the speaker to report ACTIVE
  private lostReported = false; // Lost contact is logged once, not on every poll
  private discarded = false;

  private followMulticast = false; // followMulticast option, off by default
  private _group = ""; // The speaker's multicast group as "ip:port", or "" if none
  private groupRead = false; // network/ipv4 read; again after contact is regained
  private followed: { [device: string]: { close(): void }[] } = {}; // Group devices
  private settleTimer?: CancelablePromise<void>; // Confirming read, once the group is quiet
  private bootHold?: CancelablePromise<void>; // Releases boot again
  private toConfirm: { [endPoint: string]: boolean } = {}; // Endpoints to read then

  public constructor(private socket: NetworkTCP) {
    super(socket);
    socket.subscribe("finish", () => this.discard());

    if (socket.enabled) {
      const options = GenelecUnicast.parseOptions(
        socket.options,
        socket.fullName,
      );
      if (options.auth) {
        // Always include a space after "Basic"
        this.auth = "Basic " + this.toBase64(options.auth);
      } else {
        console.warn("No credentials in driver options, trying default");
        // Make sure to include the space after "Basic"
        this.auth = "Basic YWRtaW46YWRtaW4="; // default admin:admin
      }
      if (options.pollSec !== undefined) {
        if (typeof options.pollSec === "number" && options.pollSec >= 0)
          this.pollMs = options.pollSec && Math.max(1, options.pollSec) * 1000;
        else
          console.warn(socket.fullName + " ignored pollSec " + options.pollSec);
      }
      if (options.followMulticast === true) this.followMulticast = true;

      this.refresh();
      this.schedulePoll();
    }
  }

  private discard() {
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

  /* Driver options are "user:password", as before 2.0.0, or JSON */
  private static parseOptions(options: string, device: string): DriverOptions {
    const text = (options || "").trim();
    if (text.charAt(0) !== "{") return { auth: text };
    try {
      return JSON.parse(text) as DriverOptions;
    } catch (err) {
      console.error(
        device + " driver options are not valid JSON, using defaults: " + err,
      );
      return {};
    }
  }

  /* With polling off, check every kRetryMs, reading only while contact is lost or the
     speaker hasn't been fully read */
  private schedulePoll() {
    this.poller = wait(this.pollMs || kRetryMs);
    this.poller.then(() => {
      this.poller = undefined;
      if (this.discarded) return;
      // Local lookup, no request: finds group devices added later even with polling off
      if (this.followMulticast) this.followGroup();
      if (this.pollMs || this.needFullRead)
        this.refresh().then(() => {
          if (!this.discarded) this.schedulePoll();
        });
      else this.schedulePoll();
    });
  }

  /* Read the speaker's state. A request made while a read is running is done right after. */
  private async refresh() {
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
    } finally {
      this.refreshing = false;
    }
  }

  /* Routine reads cover what multicast and other controllers can change. Zone and AoIP name
     never change, so they're read once. A full read also covers inputs, and is repeated
     until it succeeds, which needs the speaker awake: asleep, it answers 503. */
  private async readState() {
    if (!(await this.getPowerStatus())) return; // Unreachable
    if (!this.staticRead)
      this.staticRead = (await this.getZone()) && (await this.getAOIPName());
    // Always read the group, so group is published, and GenelecMulticast can find this
    // speaker to store a startup profile, even when not following
    if (!this.groupRead) this.groupRead = await this.getGroup();
    if (this.followMulticast) this.followGroup();
    if (!this._active) return; // Asleep
    const full = this.needFullRead;
    const volumeRead = await this.getVolumeLevel();
    const profileRead = await this.getProfileList();
    if (full && volumeRead && profileRead && (await this.getInputSources()))
      this.needFullRead = false;
  }

  /* Read the speaker's multicast group. A new group replaces the followed devices. */
  private async getGroup(): Promise<boolean> {
    try {
      const response = await this.sendRequest("network/ipv4");
      if (!response) return false; // Failed or asleep, already handled
      const data = response.interpreted as NetworkConfig;
      const group =
        data.volIp && data.volIp !== "0.0.0.0"
          ? data.volIp + ":" + data.volPort
          : "";
      if (group !== this._group) {
        this.unfollowAll();
        this._group = group;
      }
      return true;
    } catch (err) {
      console.error("Failed to read multicast group:", err);
      return false;
    }
  }

  /* Follow every group device not yet followed. Devices are looked up on every read, so
     one added later is found too. */
  private followGroup() {
    if (!this._group) return;
    for (const name in Network) {
      if (this.followed[name]) continue;
      const device: any = Network[name];
      if (
        device.driverName === kMulticastDriver &&
        device.groupAddress + ":" + device.groupPort === this._group
      ) {
        const accessors: { close(): void }[] = [];
        for (const prop of kFollowedProps) {
          /* A subscription made before the group device is live gets a first callback
             carrying its startup default (level -130), not something it sent. Skip that. */
          let live = false;
          const accessor = this.getProperty(
            "Network." + name + "." + prop,
            (value: any) => {
              if (live) this.groupChanged(prop, value);
              else live = true;
            },
          );
          if (accessor.available) live = true;
          accessors.push(accessor);
        }
        this.followed[name] = accessors;
        console.info(
          this.socket.fullName + " follows multicast device " + name,
        );
      }
    }
  }

  private unfollowAll() {
    for (const name in this.followed)
      for (const accessor of this.followed[name]) accessor.close();
    this.followed = {};
  }

  /* A followed group device sent a change. Show it at once without a request, unless the
     speaker is asleep and so rejected it. Once the group has been quiet for kSettleMs, read
     what changed from the speaker to confirm. */
  private groupChanged(prop: string, value: any) {
    if (this.discarded) return;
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
        // Momentary on the group device: only the press is news, not the release. Never
        // mirrored - a BOOT restarts the speaker, and this driver reads what came of it
        if (!value) return;
        this.toConfirm["device/pwr"] = true;
        break;
    }
    if (this.settleTimer) this.settleTimer.cancel();
    this.settleTimer = wait(kSettleMs);
    this.settleTimer.then(() => {
      this.settleTimer = undefined;
      if (!this.discarded) this.confirmGroup();
    });
  }

  /* One read of each endpoint a group device changed */
  private async confirmGroup() {
    const endPoints = this.toConfirm;
    this.toConfirm = {};
    if (endPoints["device/pwr"]) await this.getPowerStatus();
    if (endPoints["audio/volume"]) await this.getVolumeLevel();
    if (endPoints["profile/list"]) await this.getProfileList();
  }

  private async getVolumeLevel(): Promise<boolean> {
    try {
      const response = await this.sendRequest("audio/volume");
      if (!response) return false; // Failed or asleep, already handled
      if (this.queueBusy()) return true; // A command is on its way, so this may be stale
      const data = response.interpreted as AudioStatus;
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
    } catch (err) {
      console.error("Failed to read volume:", err);
      return false;
    }
  }

  private async getPowerStatus(): Promise<boolean> {
    try {
      const response = await this.sendRequest("device/pwr");
      if (!response) return false; // Failed, already handled
      const data = response.interpreted as DevicePowerStatus;
      const active = data.state === "ACTIVE";
      if (active !== this._active) {
        this._active = active;
        this.changed("active");
      }
      return true;
    } catch (err) {
      console.error("Failed to read power:", err);
      return false;
    }
  }

  private async getProfileList(): Promise<boolean> {
    try {
      const response = await this.sendRequest("profile/list");
      if (!response) return false; // Failed or asleep, already handled
      if (this.queueBusy()) return true; // A command is on its way, so this may be stale
      const data = response.interpreted as ProfileStatus;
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
    } catch (err) {
      console.error("Failed to read profile:", err);
      return false;
    }
  }

  private async getZone(): Promise<boolean> {
    try {
      const response = await this.sendRequest("network/zone");
      if (!response) return false; // Failed or asleep, already handled
      const data = response.interpreted as Zone;
      this.zone = data.name;
      return true;
    } catch (err) {
      console.error("Failed to read zone:", err);
      return false;
    }
  }

  private async getAOIPName(): Promise<boolean> {
    try {
      const response = await this.sendRequest("aoip/dante/identity");
      if (!response) return false; // Failed or asleep, already handled
      const data = response.interpreted as AoipIdentity;
      this.aoipName = data.fname;
      return true;
    } catch (err) {
      console.error("Failed to read AoIP name:", err);
      return false;
    }
  }

  private async getInputSources(): Promise<boolean> {
    try {
      const response = await this.sendRequest("audio/inputs");
      if (!response) return false; // Failed or asleep, already handled
      if (this.queueBusy()) return true; // A command is on its way, so this may be stale
      const data = response.interpreted as Inputs;
      let aoip01 = false;
      let aoip02 = false;
      let analog = false;
      data.input.forEach((input) => {
        if (input === "AoIP01") aoip01 = true;
        else if (input === "AoIP02") aoip02 = true;
        else if (input === "A") analog = true;
      });
      this.known.aoip01 = aoip01;
      this.known.aoip02 = aoip02;
      this.known.analog = analog;
      this.showInputs(aoip01, aoip02, analog);
      return true;
    } catch (err) {
      console.error("Failed to read inputs:", err);
      return false;
    }
  }

  @property("Device connected status", true)
  override get connected(): boolean {
    return this._connected;
  }
  override set connected(value: boolean) {
    this._connected = value;
  }

  @property("Mute the speaker")
  get mute(): boolean {
    return this._mute;
  }
  set mute(value: boolean) {
    this._mute = value;
    this.queueVolume();
  }

  @property(
    "Power: true wakes the speaker, false puts it in standby. Turns true once the speaker reports ACTIVE, then all settings are re-read from it. Does not change mute",
  )
  get active(): boolean {
    return this._active;
  }
  set active(value: boolean) {
    // Waking, active stays as it is until the speaker reports ACTIVE
    if (!value) this._active = false;
    this.queue("device/pwr", {
      payload: () => ({ state: value ? "ACTIVE" : "STANDBY" }),
      accepted: () => {
        if (value) this.awaitActive();
      },
      rejected: () => {}, // drain() re-reads the speaker, power included
    });
  }

  /*  Momentary, unlike active: a restart has no state to toggle. It stays true for
      kBootHoldMs so a button lights up, which is the only sign anything happened - the
      speaker drops off the network for up to a minute, and comes back at 0 dB. */
  @property("Restart the speaker. Goes back to false after 5 s; the speaker is away for up to a minute")
  get boot(): boolean {
    return this._boot;
  }
  set boot(on: boolean) {
    this.releaseBoot(); // A repeat restarts the hold
    if (!on) return; // Released by hand, or by the hold running out
    this.queue("device/pwr", {
      payload: () => ({ state: "BOOT" }),
      accepted: () => {},
      rejected: () => {}, // drain() re-reads, and losing the speaker is expected anyway
    });
    this._boot = true;
    this.bootHold = wait(kBootHoldMs);
    this.bootHold.then(() => {
      this.bootHold = undefined;
      if (!this.discarded) this.releaseBoot();
    });
  }

  private releaseBoot() {
    if (this.bootHold) {
      this.bootHold.cancel();
      this.bootHold = undefined;
    }
    if (this._boot) {
      this._boot = false;
      this.changed("boot");
    }
  }

  /* Wait for the speaker to report ACTIVE, then re-read everything. Until then it answers
     audio requests with 503: 20 ms after its reply to ACTIVE it still did. */
  private async awaitActive() {
    if (this.waking) return; // An earlier call is already waiting
    this.waking = true;
    try {
      for (let waited = 0; waited <= kWakeTimeoutMs; waited += kWakePollMs) {
        if (this.discarded) return;
        const response = await this.sendRequest("device/pwr");
        const data = response && (response.interpreted as DevicePowerStatus);
        if (data && data.state === "ACTIVE") {
          this.needFullRead = true; // Reads made while it slept failed
          await this.refresh();
          return;
        }
        await wait(kWakePollMs);
      }
      console.warn(
        this.socket.fullName +
          " did not report ACTIVE within " +
          kWakeTimeoutMs +
          " ms",
      );
    } finally {
      this.waking = false;
    }
  }

  @property(
    "Volume in dB, -130 to 0. The exact value, for text readouts and tasks; bind sliders to volumeFader",
  )
  @min(kMinLevel)
  @max(kMaxLevel)
  get level(): number {
    return this._level;
  }
  set level(value: number) {
    if (this.setLevel(value)) this.changed("volumeFader");
  }

  @property(
    "Volume as a 0-1 slider position on a fader curve: 0.5 = -18 dB, 0.1 = -60 dB, 0 = -130 dB. Bind sliders here. Same setting as level",
  )
  @min(0)
  @max(1)
  get volumeFader(): number {
    // The curve only reaches kMinLevel at 0.0068, so the bottom of the range reads as 0
    return this._level <= kMinLevel
      ? 0
      : Math.pow(10, this._level / kVolumeCurve);
  }
  set volumeFader(value: number) {
    // NaN would fail value > 0 below and send kMinLevel
    if (isNaN(value)) return;
    const db =
      value > 0 ? (kVolumeCurve * Math.log(value)) / Math.LN10 : kMinLevel;
    if (this.setLevel(db)) this.changed("level");
  }

  /* Returns true if level took the new value, to be sent */
  private setLevel(db: number): boolean {
    if (isNaN(db)) return false;
    this._level = this.roundLevel(this.clampLevel(db));
    this.queueVolume();
    return true;
  }

  /* Level and mute travel together in audio/volume */
  private queueVolume() {
    this.queue("audio/volume", {
      payload: () => ({ level: this._level, mute: this._mute }),
      accepted: (sent) => {
        this.known.level = sent.level as number;
        this.known.mute = sent.mute as boolean;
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

  /*  No @min/@max here: Blocks clamps to those before the setter runs, so 7 would recall
      profile 5. Out-of-range profiles are rejected instead. */
  @property("Profile recalled now, 0 (default) to 5. Leaves the startup profile alone")
  get profile(): number {
    return this._profile;
  }
  set profile(value: number) {
    this.recall(value, false);
  }

  @property(
    "Profile the speaker uses after a reboot, 0 (default) to 5. Setting it also recalls that profile now, as the API has no separate command",
  )
  get startupProfile(): number {
    return this._startupProfile;
  }
  set startupProfile(value: number) {
    this.recall(value, true);
  }

  /*  PUT /profile/restore always recalls the profile; its "startup" flag decides whether
      the speaker also keeps it for the next boot. Both properties therefore go out on the
      same endpoint, so a newer set replaces an unsent older one. */
  private recall(value: number, startup: boolean) {
    const id = Math.round(value);
    if (!(id >= 0 && id <= kMaxProfile)) {
      console.warn(this.socket.fullName + " ignored profile " + value);
      return;
    }
    this._profile = id;
    if (startup) this._startupProfile = id;
    this.queue("profile/restore", {
      payload: () => ({ id: id, startup: startup }),
      accepted: (sent) => {
        this.known.profile = sent.id as number;
        if (sent.startup) this.known.startupProfile = sent.id as number;
      },
      rejected: () => {
        this._profile = this.known.profile;
        this._startupProfile = this.known.startupProfile;
        this.changed("profile");
        this.changed("startupProfile");
      },
    });
    // Blocks notifies the property that was set; a startup set changes the other one too
    if (startup) this.changed("profile");
  }

  @property("Enable AoIP01 source")
  get enableAoIP01(): boolean {
    return this._enableAoIP01;
  }
  set enableAoIP01(value: boolean) {
    this._enableAoIP01 = value;
    this.queueInputs();
  }

  @property("Enable AoIP02 source")
  get enableAoIP02(): boolean {
    return this._enableAoIP02;
  }
  set enableAoIP02(value: boolean) {
    this._enableAoIP02 = value;
    this.queueInputs();
  }

  @property("Enable Analog source. A speaker without an analog input rejects it")
  get enableAnalog(): boolean {
    return this._enableAnalog;
  }
  set enableAnalog(value: boolean) {
    this._enableAnalog = value;
    this.queueInputs();
  }

  /*  Published so a GenelecMulticast device can find the speakers in its group,
      to store a startup profile - which multicast itself cannot do */
  @property("The speaker's multicast group as ip:port, empty if it isn't in one", true)
  get group(): string {
    return this._group;
  }

  @property("Zone name", true)
  get zone(): string {
    return this._zone;
  }
  set zone(value: string) {
    this._zone = value;
  }

  @property("Speaker AIOP fname", true)
  get aoipName(): string {
    return this._aoipName;
  }
  set aoipName(value: string) {
    this._aoipName = value;
  }

  /* All three input flags travel together in audio/inputs */
  private queueInputs() {
    this.queue("audio/inputs", {
      payload: () => {
        const input: string[] = [];
        if (this._enableAoIP01) input.push("AoIP01");
        if (this._enableAoIP02) input.push("AoIP02");
        if (this._enableAnalog) input.push("A");
        return { input: input };
      },
      accepted: (sent) => {
        const input = sent.input as string[];
        this.known.aoip01 = input.indexOf("AoIP01") >= 0;
        this.known.aoip02 = input.indexOf("AoIP02") >= 0;
        this.known.analog = input.indexOf("A") >= 0;
      },
      rejected: () => {
        this.showInputs(
          this.known.aoip01,
          this.known.aoip02,
          this.known.analog,
        );
      },
    });
  }

  private showInputs(aoip01: boolean, aoip02: boolean, analog: boolean) {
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

  /* Queue a command for drain(), replacing an unsent one to the same endpoint */
  private queue(endPoint: string, command: Command) {
    if (this.discarded) return;
    this.pending[endPoint] = command;
    if (!this.sending) this.drain();
  }

  private queueBusy(): boolean {
    if (this.sending) return true;
    for (const endPoint in this.pending) return true;
    return false;
  }

  /* Send pending commands one at a time, kMinSendIntervalMs apart. If the speaker rejected
     any, re-read it afterwards. */
  private async drain() {
    this.sending = true;
    let rejected = false;
    try {
      for (;;) {
        let endPoint: string | undefined;
        for (const key in this.pending) {
          endPoint = key;
          break;
        }
        if (endPoint === undefined || this.discarded) break;
        const command = this.pending[endPoint];
        delete this.pending[endPoint];
        const payload = command.payload();
        if (await this.sendCommand(endPoint, payload)) command.accepted(payload);
        else {
          command.rejected();
          rejected = true;
        }
        await wait(kMinSendIntervalMs);
      }
    } finally {
      this.sending = false;
    }
    if (rejected && !this.discarded) {
      this.needFullRead = true;
      this.refresh();
    }
  }

  /* Returns true if the speaker accepted the command */
  private async sendCommand(
    endPoint: string,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    if (!this.socket.enabled) {
      this.connected = false;
      return false;
    }

    try {
      await SimpleHTTP.newRequest(
        `http://${this.socket.address}:${this.socket.port}/public/v1/${endPoint}`,
      )
        .header("Authorization", this.auth)
        .put(JSON.stringify(payload));

      this.inContact();
      return true;
    } catch (err) {
      this.requestFailed(err);
      return false;
    }
  }

  private async sendRequest(endPoint: string): Promise<any> {
    if (!this.socket.enabled) {
      this.connected = false;
      return undefined;
    }

    try {
      const response = await SimpleHTTP.newRequest(
        `http://${this.socket.address}:${this.socket.port}/public/v1/${endPoint}`,
        { interpretResponse: true },
      )
        .header("Authorization", this.auth)
        .get();

      this.inContact();

      return response;
    } catch (err) {
      this.requestFailed(err);
      return undefined;
    }
  }

  private inContact() {
    if (this.lostReported) {
      console.info(this.socket.fullName + " is reachable again");
      this.lostReported = false;
    }
    if (!this._connected) this.connected = true;
  }

  /* A 503 means the speaker is reachable but asleep (STANDBY or ISS sleep), so it's
     connected but not active. Anything else means it can't be controlled, which is logged
     once until contact is regained, and asks for a full read then. */
  private requestFailed(err: any) {
    if (String(err).indexOf("Status 503") >= 0) {
      if (!this._connected) this.connected = true;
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
    this.groupRead = false; // It may come back reconfigured, or be another speaker
    if (this._connected) this.connected = false;
  }

  /*  Utility methods */

  /* Round to 0.1 dB, the speaker's resolution. Also cleans up read-back values, which
     arrive as float32, e.g. -114.099998 */
  private roundLevel(db: number): number {
    return Math.round(db * 10) / 10;
  }

  /* Only on the way out: a level set below kMinLevel elsewhere - the firmware itself goes
     to -200 - is still shown as the speaker reports it */
  private clampLevel(db: number): number {
    return Math.min(kMaxLevel, Math.max(kMinLevel, db));
  }

  private toBase64(str: string): string {
    const chars =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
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
}

/* Driver options, when given as JSON */
interface DriverOptions {
  auth?: string; // user:password
  pollSec?: number; // Between routine polls; 0 = off
  followMulticast?: boolean; // Read the speaker when its group device sends; default false
}

/* GET network/ipv4 */
interface NetworkConfig {
  hostname: string;
  mode: "auto" | "static";
  ip: string;
  mask: string;
  gw: string;
  volIp: string; // Multicast group address; 0.0.0.0 = not in a group
  volPort: number; // Multicast group port
}

/* A command waiting in the send queue */
interface Command {
  payload: () => Record<string, unknown>; // Built when sent, from the values at that time
  accepted: (sent: Record<string, unknown>) => void;
  rejected: () => void; // Show the speaker's last known values again
}

/* GET device/pwr */
interface DevicePowerStatus {
  state: "ACTIVE" | "STANDBY" | "ISS_SLEEP" | "PWR_FAIL";
  poeAllocatedPwr: number;
  poePd15W: boolean;
}

/* GET audio/volume */
interface AudioStatus {
  level: number; // dB, the API allows -200 to 0
  mute: boolean;
}

/* GET device/led */
interface LedStatus {
  ledIntensity: number; // 0–100
  rj45Leds: boolean;
  hideClip: boolean;
}

/* GET profile/list  */
interface Profile {
  id: number;
  name: string;
}

interface ProfileStatus {
  selected: number;
  startup: number;
  list: Profile[];
}
/* GET network/zone */
interface Zone {
  zone: number;
  name: string;
}
/* GET aoip identity */
interface AoipIdentity {
  id: string;
  name: string;
  fname: string;
  mac: string;
  locked: boolean;
}
/* GET Input sources available */
interface Inputs {
  input: ("AoIP01" | "AoIP02" | "A")[];
}
