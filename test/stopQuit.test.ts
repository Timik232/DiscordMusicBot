import test from "node:test";
import assert from "node:assert/strict";
import type { ChatInputCommandInteraction, Client } from "discord.js";

import { AudioPlayer } from "../src/discordBot/AudioPlayer.ts";
import type { Connection } from "../src/discordBot/Connection.ts";
import { Bot } from "../src/discordBot/DiscordBot.ts";
import { Quit } from "../src/discordBot/Commands/Quit.ts";

/**
 * Behaviour contract (2026-11-28):
 *   - "Stop" only stops the music; the bot stays in the voice channel.
 *   - /quit stops the music AND makes the bot leave the voice channel.
 * No Discord traffic: the voice connection and the interactions are fakes.
 */

const GUILD = "guild-1";

interface ConnectionProbe {
    playerStops: number;
    destroys: number;
    /** Set by the fake pipe-mode timer if it ever fires. */
    pipeFired: boolean;
}

function newBot(): Bot {
    // The constructor only stores config/fileWorker and creates an offline Client.
    return new Bot({} as never, {} as never);
}

/** Register a fake per-guild connection that counts player.stop()/connection.destroy(). */
function installConnection(bot: Bot, withPipeMode = true): ConnectionProbe {
    const probe: ConnectionProbe = { playerStops: 0, destroys: 0, pipeFired: false };
    const pipeTimer = withPipeMode ? setTimeout(() => { probe.pipeFired = true; }, 40) : undefined;
    const conn = {
        guildId: GUILD,
        player: {
            stop: () => {
                probe.playerStops++;
            },
        },
        connection: {
            destroy: () => {
                probe.destroys++;
            },
        },
        ...(withPipeMode ? { pipeMode: { sound: "boom", timer: pipeTimer } } : {}),
    } as unknown as Connection;
    bot.connections.set(GUILD, conn);
    return probe;
}

type Reply = { content?: string; ephemeral?: boolean };

function commandInteraction(guildId: string) {
    const replies: Reply[] = [];
    return {
        guildId,
        replies,
        followUp: async (options: Reply) => {
            replies.push(options);
            return {} as never;
        },
    } as unknown as ChatInputCommandInteraction & { replies: Reply[] };
}

function buttonInteraction(customId: string, guildId: string) {
    const replies: Reply[] = [];
    return {
        customId,
        guildId,
        replies,
        reply: async (options: Reply) => {
            replies.push(options);
            return {} as never;
        },
    } as never as Parameters<Bot["handleButtonClick"]>[1] & { replies: Reply[] };
}

test("stop(): stops playback but keeps the voice connection", () => {
    const bot = newBot();
    const probe = installConnection(bot);

    const stopped = new AudioPlayer(bot).stop(GUILD);

    assert.equal(stopped, true);
    assert.equal(probe.playerStops, 1, "player.stop() must be called once");
    assert.equal(probe.destroys, 0, "stop must NOT destroy the voice connection");
    assert.ok(bot.connections.has(GUILD), "bot must stay connected to the channel");
});

test("stop(): cancels pipe mode so no random sounds keep playing", async () => {
    const bot = newBot();
    const probe = installConnection(bot, true);

    new AudioPlayer(bot).stop(GUILD);

    assert.equal(bot.connections.get(GUILD)?.pipeMode, undefined);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(probe.pipeFired, false, "the pipe-mode timer must really be cleared, not just forgotten");
});

test("stop(): without a voice connection returns false", () => {
    const bot = newBot();

    assert.equal(new AudioPlayer(bot).stop(GUILD), false);
    assert.equal(new AudioPlayer(bot).stop(""), false);
});

test("quit(): stops playback and destroys the voice connection", () => {
    const bot = newBot();
    const probe = installConnection(bot);

    const quit = new AudioPlayer(bot).quit(GUILD);

    assert.equal(quit, true);
    assert.equal(probe.playerStops, 1, "player.stop() must be called once");
    assert.equal(probe.destroys, 1, "voice connection must be destroyed exactly once");
    assert.equal(bot.connections.get(GUILD)?.pipeMode, undefined);
});

test("quit(): without a voice connection returns false", () => {
    const bot = newBot();

    assert.equal(new AudioPlayer(bot).quit(GUILD), false);
});

test("stop() while a download is running discards the track when the download finishes", () => {
    const bot = newBot();
    installConnection(bot, false);
    const player = new AudioPlayer(bot);

    const ticket = player.downloadTicket(GUILD);
    assert.ok(ticket, "connected bot must hand out a download ticket");
    assert.equal(player.isCancelled(ticket), false, "ticket is valid until a stop happens");

    player.stop(GUILD);

    assert.equal(player.isCancelled(ticket), true, "a stop during the download must cancel the pending play");
});

test("downloadTicket(): no ticket without a voice connection", () => {
    assert.equal(new AudioPlayer(newBot()).downloadTicket(GUILD), null);
});

test("quit() (and the following cleanup) invalidates pending downloads too", () => {
    const bot = newBot();
    installConnection(bot, false);
    const player = new AudioPlayer(bot);
    const ticket = player.downloadTicket(GUILD)!;

    player.quit(GUILD);
    bot.connections.delete(GUILD); // what the voice stateChange handler does after destroy()

    assert.equal(player.isCancelled(ticket), true);
});

test("/quit: leaves the voice channel and tells the user", async () => {
    const bot = newBot();
    const probe = installConnection(bot);
    const interaction = commandInteraction(GUILD);

    assert.equal(Quit.name, "quit");
    await Quit.run.call(bot, {} as Client, interaction);

    assert.equal(probe.playerStops, 1);
    assert.equal(probe.destroys, 1, "/quit must make the bot leave the voice channel");
    assert.equal(interaction.replies.length, 1);
    assert.equal(interaction.replies[0].ephemeral, true);
    assert.match(interaction.replies[0].content ?? "", /left/i);
});

test("/quit: without a voice channel answers 'not connected' and destroys nothing", async () => {
    const bot = newBot();
    const interaction = commandInteraction(GUILD);

    await Quit.run.call(bot, {} as Client, interaction);

    assert.equal(interaction.replies.length, 1);
    assert.match(interaction.replies[0].content ?? "", /not connected/i);
});

test("⏹️ Stop button: stops the music and the bot stays in the channel", async () => {
    const bot = newBot();
    const probe = installConnection(bot);
    const interaction = buttonInteraction("playback_stop", GUILD);

    await bot.handleButtonClick({} as Client, interaction);

    assert.equal(probe.playerStops, 1);
    assert.equal(probe.destroys, 0, "Stop button must NOT disconnect the bot");
    assert.ok(bot.connections.has(GUILD));
    assert.equal(interaction.replies.length, 1);
    assert.equal(interaction.replies[0].ephemeral, true);
    assert.match(interaction.replies[0].content ?? "", /stopped/i);
    assert.doesNotMatch(interaction.replies[0].content ?? "", /disconnected/i);
});

test("⏹️ Stop button: without a voice channel answers 'not connected'", async () => {
    const bot = newBot();
    const interaction = buttonInteraction("playback_stop", GUILD);

    await bot.handleButtonClick({} as Client, interaction);

    assert.equal(interaction.replies.length, 1);
    assert.match(interaction.replies[0].content ?? "", /not connected/i);
});
