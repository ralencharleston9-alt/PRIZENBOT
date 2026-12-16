
const {
  Client,
  GatewayIntentBits,
  PermissionFlagsBits,
  ChannelType,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  SlashCommandBuilder,
  REST,
  Routes,
  Events
} = require("discord.js");

const fs = require("node:fs");
const path = require("node:path");

// ========================================
// PRIZEN BOT — discord.js v14
// ========================================

const TOKEN = process.env.BOT_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID;
const STAFF_ROLE_ID = process.env.STAFF_ROLE_ID || "";

if (!TOKEN || !CLIENT_ID || !GUILD_ID) {
  console.error("Missing BOT_TOKEN, CLIENT_ID, or GUILD_ID.");
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages
  ]
});

const COLORS = {
  purple: 0x8B5CF6,
  dark: 0x171323,
  red: 0xED4245,
  green: 0x57F287
};

const DATA_FILE = path.join(__dirname, "data.json");

const defaultData = () => ({
  giveaways: {},
  warnings: {},
  tickets: {},
  raidModeGuilds: [],
  locks: {},
  conversations: {}
});

let data = defaultData();
let saveQueue = Promise.resolve();

function loadData() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      data = defaultData();
      return;
    }

    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));

    data = {
      ...defaultData(),
      ...parsed,
      giveaways: parsed.giveaways || {},
      warnings: parsed.warnings || {},
      tickets: parsed.tickets || {},
      raidModeGuilds: parsed.raidModeGuilds || [],
      locks: parsed.locks || {},
      conversations: parsed.conversations || {}
    };
  } catch (error) {
    console.error("Could not load data.json:", error.message);
    console.error("Back up and repair the JSON file before restarting.");
    process.exit(1);
  }
}

function saveData() {
  saveQueue = saveQueue.catch(() => {}).then(async () => {
    const tempFile = `${DATA_FILE}.tmp`;

    await fs.promises.writeFile(
      tempFile,
      JSON.stringify(data, null, 2),
      "utf8"
    );

    await fs.promises.rename(tempFile, DATA_FILE);
  });

  return saveQueue;
}

loadData();

const spamTracker = new Map();
const joinTracker = new Map();
const activeTimers = new Map();

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function makeEmbed(title, description, color = COLORS.purple) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(description)
    .setTimestamp();
}

function isRaidMode(guildId) {
  return data.raidModeGuilds.includes(guildId);
}

async function isStaff(interaction) {
  if (!interaction.inGuild()) return false;

  const permissions = interaction.memberPermissions;

  if (
    permissions?.has(PermissionFlagsBits.Administrator) ||
    permissions?.has(PermissionFlagsBits.ManageGuild)
  ) {
    return true;
  }

  if (!STAFF_ROLE_ID) return false;

  try {
    const member = await interaction.guild.members.fetch(
      interaction.user.id
    );

    return member.roles.cache.has(STAFF_ROLE_ID);
  } catch {
    return false;
  }
}

async function requireStaff(interaction) {
  if (await isStaff(interaction)) return true;

  const reply = {
    content: "You need the required staff permissions to use this command.",
    ephemeral: true
  };

  if (interaction.deferred) {
    await interaction.editReply(reply);
  } else if (interaction.replied) {
    await interaction.followUp(reply);
  } else {
    await interaction.reply(reply);
  }

  return false;
}

async function getTextChannel(guild, name) {
  let channel = guild.channels.cache.find(
    c => c.name === name && c.type === ChannelType.GuildText
  );

  if (!channel) {
    channel = await guild.channels.create({
      name,
      type: ChannelType.GuildText,
      reason: "PRIZEN bot setup"
    });
  }

  return channel;
}

async function logToGuild(guild, message) {
  try {
    const channel = guild.channels.cache.find(
      c =>
        c.name === "security-logs" &&
        c.type === ChannelType.GuildText
    );

    if (channel) {
      await channel.send({
        content: message,
        allowedMentions: { parse: [] }
      });
    }
  } catch (error) {
    console.error("Could not send security log:", error.message);
  }
}

async function safeReply(interaction, content) {
  const payload = {
    content,
    ephemeral: true,
    allowedMentions: { parse: [] }
  };

  try {
    if (interaction.deferred) {
      await interaction.editReply(payload);
    } else if (interaction.replied) {
      await interaction.followUp(payload);
    } else {
      await interaction.reply(payload);
    }
  } catch (error) {
    console.error("Could not reply to interaction:", error.message);
  }
}

// ========================================
// GITKLUB — TWO-WAY STAFF DM SYSTEM
// ========================================

function conversationKey(userId) {
  return `${GUILD_ID}:${userId}`;
}

function getConversation(userId) {
  return data.conversations[conversationKey(userId)] || null;
}

function createConversation(userId, staffId = null) {
  const key = conversationKey(userId);

  if (!data.conversations[key]) {
    data.conversations[key] = {
      guildId: GUILD_ID,
      userId,
      openedAt: Date.now(),
      closedAt: null,
      openedBy: staffId,
      messages: []
    };
  }

  return data.conversations[key];
}

function recordConversationMessage(userId, message) {
  const conversation = createConversation(userId);

  conversation.messages ||= [];
  conversation.messages.push({
    ...message,
    at: Date.now()
  });

  // Keep the most recent 200 messages.
  if (conversation.messages.length > 200) {
    conversation.messages = conversation.messages.slice(-200);
  }

  return saveData();
}

async function getMainGuild() {
  return client.guilds.fetch(GUILD_ID).catch(() => null);
}

async function isAuthorizedStaffUser(userId) {
  const guild = await getMainGuild();
  if (!guild) return false;

  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return false;

  if (
    member.permissions.has(PermissionFlagsBits.Administrator) ||
    member.permissions.has(PermissionFlagsBits.ManageGuild)
  ) {
    return true;
  }

  return Boolean(
    STAFF_ROLE_ID && member.roles.cache.has(STAFF_ROLE_ID)
  );
}

async function getStaffMembers() {
  const guild = await getMainGuild();
  if (!guild || !STAFF_ROLE_ID) return [];

  const role = await guild.roles.fetch(STAFF_ROLE_ID).catch(() => null);
  if (!role) return [];

  await guild.members.fetch().catch(() => null);

  return [...role.members.values()];
}

function getDMContent(message) {
  const text = message.content?.trim() || "";
  const attachments = [...message.attachments.values()]
    .map(file => file.url);

  return [
    text,
    ...attachments.map(url => `Attachment: ${url}`)
  ].filter(Boolean).join("\n").slice(0, 3500);
}

async function mirrorToStaff(userId, content, excludeId = null) {
  const staffMembers = await getStaffMembers();

  const embed = makeEmbed(
    "PRIZEN | Member Message",
    `**Member:** <@${userId}>\n` +
    `**User ID:** \`${userId}\`\n\n` +
    `**Message:**\n${content.slice(0, 3000) || "(No text content)"}\n\n` +
    `Use \`!reply ${userId} your message\` to respond.`,
    COLORS.purple
  );

  let delivered = 0;

  for (const staff of staffMembers) {
    if (staff.id === excludeId || staff.user.bot) continue;

    try {
      await staff.send({ embeds: [embed] });
      delivered++;
    } catch (error) {
      console.warn(`Could not DM staff member ${staff.id}:`, error.message);
    }
  }

  return delivered;
}

async function mirrorStaffReply(userId, staffId, content) {
  const staffMembers = await getStaffMembers();

  const embed = makeEmbed(
    "PRIZEN | Staff Reply",
    `**Member:** <@${userId}>\n` +
    `**Staff:** <@${staffId}>\n\n` +
    `**Reply:**\n${content.slice(0, 3000)}`,
    COLORS.green
  );

  for (const staff of staffMembers) {
    if (staff.id === staffId || staff.user.bot) continue;

    try {
      await staff.send({ embeds: [embed] });
    } catch (error) {
      console.warn(`Could not mirror staff reply to ${staff.id}:`, error.message);
    }
  }
}

async function sendMemberDM(userId, content) {
  const user = await client.users.fetch(userId).catch(() => null);
  if (!user) return false;

  try {
    await user.send({
      embeds: [
        makeEmbed(
          "PRIZEN | Staff Message",
          content.slice(0, 3500),
          COLORS.purple
        )
      ],
      allowedMentions: { parse: [] }
    });

    return true;
  } catch {
    return false;
  }
}

async function handleStaffDM(message, args) {
  const command = (args.shift() || "").toLowerCase();

  if (command === "help") {
    return message.reply({
      embeds: [
        makeEmbed(
          "Gitklub | Staff DM Commands",
          [
            "**Start a conversation**",
            "`!dm USER_ID message`",
            "",
            "**Reply to a member**",
            "`!reply USER_ID message`",
            "",
            "**Close a conversation**",
            "`!close USER_ID`",
            "",
            "**Reopen a conversation**",
            "`!reopen USER_ID`",
            "",
            "Member messages are automatically forwarded to staff.",
            "Staff replies are delivered to the member and mirrored to other staff."
          ].join("\n")
        )
      ]
    });
  }

  if (command === "dm" || command === "reply") {
    const userId = args.shift();
    const content = args.join(" ").trim();

    if (!userId || !/^\d{17,20}$/.test(userId)) {
      return message.reply("Usage: `!dm USER_ID message`");
    }

    if (!content) {
      return message.reply("You need to include a message.");
    }

    if (userId === message.author.id || userId === client.user.id) {
      return message.reply("You cannot start a conversation with yourself or the bot.");
    }

    const guild = await getMainGuild();
    if (!guild) return message.reply("The PRIZEN server is unavailable.");

    const member = await guild.members.fetch(userId).catch(() => null);

    if (!member || member.user.bot) {
      return message.reply("That user must be a non-bot member of PRIZEN.");
    }

    const conversation = createConversation(userId, message.author.id);

    if (command === "reply" && conversation.closedAt) {
      return message.reply("This conversation is closed. Use `!reopen USER_ID` first.");
    }

    const sent = await sendMemberDM(userId, content);

    if (!sent) {
      return message.reply(
        "I couldn't DM that member. They may have server DMs disabled."
      );
    }

    conversation.closedAt = null;

    await recordConversationMessage(userId, {
      senderId: message.author.id,
      senderType: "staff",
      content,
      action: command
    });

    await mirrorStaffReply(userId, message.author.id, content);

    return message.reply(
      `Message delivered to <@${userId}>.`
    );
  }

  if (command === "close" || command === "reopen") {
    const userId = args.shift();

    if (!userId || !/^\d{17,20}$/.test(userId)) {
      return message.reply(`Usage: \`!${command} USER_ID\``);
    }

    const conversation = getConversation(userId);

    if (!conversation) {
      return message.reply("No conversation exists for that member.");
    }

    if (command === "close") {
      conversation.closedAt = Date.now();
    } else {
      conversation.closedAt = null;
    }

    await saveData();

    const staffMembers = await getStaffMembers();

    for (const staff of staffMembers) {
      if (staff.id === message.author.id) continue;

      try {
        await staff.send(
          `Conversation with <@${userId}> was ${command}d by <@${message.author.id}>.`
        );
      } catch {}
    }

    return message.reply(
      `Conversation with <@${userId}> has been ${command}d.`
    );
  }

  return message.reply("Unknown command. Use `!help` to see staff commands.");
}

async function handleGitklubDM(message) {
  if (message.author.bot || message.guild) return;

  const raw = message.content?.trim() || "";

  // Staff commands are only available to authorized staff.
  if (raw.startsWith("!")) {
    const isAuthorized = await isAuthorizedStaffUser(message.author.id);

    if (isAuthorized) {
      const args = raw.slice(1).split(/\s+/);
      return handleStaffDM(message, args);
    }
  }

  const userId = message.author.id;
  const content = getDMContent(message);

  if (!content) {
    return message.reply("Send a text message or an attachment so staff can review it.");
  }

  const conversation = createConversation(userId);

  if (conversation.closedAt) {
    conversation.closedAt = null;
  }

  await recordConversationMessage(userId, {
    senderId: userId,
    senderType: "member",
    content
  });

  const delivered = await mirrorToStaff(userId, content);

  if (delivered === 0) {
    return message.reply(
      "Your message was saved, but I couldn't deliver it to staff. Please try again later or use the PRIZEN support ticket."
    );
  }

  return message.reply(
    "Your message has been sent to PRIZEN staff. A staff member can reply to you here."
  );
}

client.on(Events.MessageCreate, async message => {
  if (message.guild || message.author.bot) return;

  try {
    await handleGitklubDM(message);
  } catch (error) {
    console.error("Gitklub DM system error:", error);

    try {
      await message.reply("Something went wrong processing your message.");
    } catch {}
  }
});

// ========================================
// SLASH COMMANDS
// ========================================

const commands = [
  new SlashCommandBuilder()
    .setName("setup")
    .setDescription("Create the basic PRIZEN server channels")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder()
    .setName("warn")
    .setDescription("Warn a member")
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption(o =>
      o.setName("member").setDescription("Member to warn").setRequired(true))
    .addStringOption(o =>
      o.setName("reason").setDescription("Warning reason")
        .setRequired(true).setMaxLength(500)),

  new SlashCommandBuilder()
    .setName("timeout")
    .setDescription("Temporarily timeout a member")
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption(o =>
      o.setName("member").setDescription("Member to timeout").setRequired(true))
    .addIntegerOption(o =>
      o.setName("minutes").setDescription("Duration, maximum 40320 minutes")
        .setRequired(true).setMinValue(1).setMaxValue(40320))
    .addStringOption(o =>
      o.setName("reason").setDescription("Reason")
        .setRequired(false).setMaxLength(500)),

  new SlashCommandBuilder()
    .setName("purge")
    .setDescription("Delete recent messages")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addIntegerOption(o =>
      o.setName("amount").setDescription("Number of messages, 1–100")
        .setRequired(true).setMinValue(1).setMaxValue(100)),

  new SlashCommandBuilder()
    .setName("lock")
    .setDescription("Prevent members from sending messages")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

  new SlashCommandBuilder()
    .setName("unlock")
    .setDescription("Remove the channel message restriction")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

  new SlashCommandBuilder()
    .setName("raidmode")
    .setDescription("Toggle PRIZEN raid-protection mode")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder()
    .setName("giveaway")
    .setDescription("Start a button-entry giveaway")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(o =>
      o.setName("prize").setDescription("Prize being offered")
        .setRequired(true).setMaxLength(200))
    .addIntegerOption(o =>
      o.setName("minutes").setDescription("Duration in minutes")
        .setRequired(true).setMinValue(1).setMaxValue(10080)),

  new SlashCommandBuilder()
    .setName("ticket-panel")
    .setDescription("Post a support ticket panel")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder()
    .setName("ticket-close")
    .setDescription("Close the current support ticket")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
].map(command => command.toJSON());

// ========================================
// COMMAND REGISTRATION
// ========================================

async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(TOKEN);

  await rest.put(
    Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID),
    { body: commands }
  );

  console.log("PRIZEN slash commands registered.");
}

// ========================================
// GIVEAWAYS
// ========================================

function giveawayRow(id, ended = false) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(ended ? `prizen_ended:${id}` : `prizen_enter:${id}`)
      .setLabel(ended ? "Giveaway Ended" : "Enter Giveaway")
      .setStyle(ended ? ButtonStyle.Secondary : ButtonStyle.Primary)
      .setEmoji(ended ? "🔒" : "🎉")
      .setDisabled(ended)
  );
}

function giveawayEmbed(giveaway, ended = false) {
  const entries = Object.keys(giveaway.entries || {}).length;

  const embed = new EmbedBuilder()
    .setColor(ended ? COLORS.dark : COLORS.purple)
    .setTitle(ended ? "PRIZEN | GIVEAWAY ENDED" : "PRIZEN | COMMUNITY GIVEAWAY")
    .setDescription(
      ended
        ? "This giveaway has officially ended. Thank you to everyone who participated."
        : "A new community giveaway is live. Enter below for your chance to win."
    )
    .addFields(
      {
        name: "Prize",
        value: `**${giveaway.prize}**`,
        inline: false
      },
      {
        name: "Hosted By",
        value: `<@${giveaway.hostId}>`,
        inline: true
      },
      {
        name: "Entries",
        value: `${entries}`,
        inline: true
      }
    )
    .setFooter({ text: "PRIZEN • Genuine Giveaways & Rewards" })
    .setTimestamp();

  if (ended) {
    embed.addFields({
      name: "Winner",
      value: giveaway.winnerId
        ? `<@${giveaway.winnerId}>`
        : "No eligible entries",
      inline: false
    });
  } else {
    embed.addFields({
      name: "Ends",
      value: `<t:${Math.floor(giveaway.endAt / 1000)}:R>`,
      inline: true
    });
  }

  return embed;
}

async function finishGiveaway(id) {
  const giveaway = data.giveaways[id];
  if (!giveaway || giveaway.resultPosted) return;

  if (!giveaway.ended) {
    giveaway.ended = true;

    const entries = Object.keys(giveaway.entries || {});

    giveaway.winnerId = entries.length
      ? entries[Math.floor(Math.random() * entries.length)]
      : null;

    giveaway.endedAt = Date.now();
    await saveData();
  }

  const guild = client.guilds.cache.get(giveaway.guildId);

  if (!guild) {
    console.error(`Giveaway ${id}: guild unavailable.`);
    return;
  }

  try {
    const channel = await guild.channels.fetch(giveaway.channelId);

    if (!channel || !channel.isTextBased()) {
      throw new Error("Giveaway channel is missing or not text-based.");
    }

    let message = null;

    try {
      message = await channel.messages.fetch(giveaway.messageId);
    } catch {
      console.warn(`Giveaway ${id}: original message could not be fetched.`);
    }

    if (message) {
      await message.edit({
        embeds: [giveawayEmbed(giveaway, true)],
        components: [giveawayRow(id, true)],
        allowedMentions: { parse: [] }
      });
    }

    giveaway.resultPosted = true;
    await saveData();

    if (giveaway.winnerId) {
      await channel.send({
        content:
          `Congratulations <@${giveaway.winnerId}>! ` +
          `You won **${giveaway.prize}**. Contact PRIZEN staff to claim it.`,
        allowedMentions: { users: [giveaway.winnerId] }
      });

      try {
        const winner = await client.users.fetch(giveaway.winnerId);

        await winner.send({
          embeds: [
            makeEmbed(
              "You Won a PRIZEN Giveaway",
              `You won **${giveaway.prize}** in **${guild.name}**.\n\n` +
              "Contact the server's staff to arrange your prize."
            )
          ]
        });
      } catch {
        await logToGuild(
          guild,
          `Could not DM giveaway winner <@${giveaway.winnerId}>. Please contact them in the server.`
        );
      }
    } else {
      await channel.send(
        `The PRIZEN giveaway for **${giveaway.prize}** ended without any entries.`
      );
    }

    await logToGuild(
      guild,
      `Giveaway ended: **${giveaway.prize}**. ` +
      `Entries: ${Object.keys(giveaway.entries || {}).length}. ` +
      `Winner: ${giveaway.winnerId ? `<@${giveaway.winnerId}>` : "None"}.`
    );
  } catch (error) {
    console.error(`Could not finish giveaway ${id}:`, error);
  }
}

function scheduleGiveaway(id) {
  if (activeTimers.has(id)) {
    clearTimeout(activeTimers.get(id));
    activeTimers.delete(id);
  }

  const giveaway = data.giveaways[id];
  if (!giveaway || giveaway.resultPosted) return;

  const delay = Math.max(0, giveaway.endAt - Date.now());

  const timer = setTimeout(async () => {
    activeTimers.delete(id);
    await finishGiveaway(id);
  }, Math.min(delay, 2_147_000_000));

  activeTimers.set(id, timer);
}

// ========================================
// TICKETS
// ========================================

function ticketCloseRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("prizen_ticket_close")
      .setLabel("Close Ticket")
      .setStyle(ButtonStyle.Danger)
  );
}

async function closeTicket(interaction, channel) {
  const ownerId = data.tickets[channel.id]?.ownerId ||
    channel.topic?.match(/PRIZEN_OWNER:(\d+)/)?.[1] ||
    channel.name.match(/^ticket-(\d+)$/)?.[1];

  const owner = ownerId === interaction.user.id;
  const staff = await isStaff(interaction);

  if (!owner && !staff) {
    return safeReply(
      interaction,
      "Only this ticket's owner or authorized staff can close it."
    );
  }

  await interaction.reply({
    content: "This ticket will close in 3 seconds.",
    ephemeral: true
  });

  await wait(3000);

  try {
    data.tickets[channel.id] = {
      ...(data.tickets[channel.id] || {}),
      ownerId: ownerId || null,
      closedAt: Date.now()
    };

    await saveData();
    await channel.delete("PRIZEN support ticket closed");
  } catch (error) {
    console.error("Ticket close failed:", error.message);
  }
}

// ========================================
// STARTUP
// ========================================

client.once(Events.ClientReady, async readyClient => {
  console.log(`PRIZEN is online as ${readyClient.user.tag}`);

  try {
    await registerCommands();
  } catch (error) {
    console.error("Slash command registration failed:", error);
  }

  for (const [id, giveaway] of Object.entries(data.giveaways)) {
    if (!giveaway.resultPosted) scheduleGiveaway(id);
  }
});

client.on(Events.Error, error => {
  console.error("Discord client error:", error);
});

// ========================================
// SLASH COMMAND INTERACTIONS
// ========================================

client.on(Events.InteractionCreate, async interaction => {
  try {
    if (interaction.isChatInputCommand()) {
      const { commandName, guild, channel } = interaction;

      if (!guild) {
        return safeReply(interaction, "Use this command inside the PRIZEN server.");
      }

      if (commandName === "setup") {
        if (!await requireStaff(interaction)) return;

        await interaction.deferReply({ ephemeral: true });

        const welcome = await getTextChannel(guild, "welcome");
        const logs = await getTextChannel(guild, "security-logs");
        const general = await getTextChannel(guild, "general");
        const support = await getTextChannel(guild, "support");

        await logs.send({
          embeds: [
            makeEmbed(
              "PRIZEN Security",
              "Security logging is ready.",
              COLORS.green
            )
          ]
        });

        await interaction.editReply(
          `Setup complete. Found or created: ${welcome}, ${logs}, ${general}, ${support}.`
        );
        return;
      }

      if (
        commandName !== "ticket-close" &&
        !await requireStaff(interaction)
      ) return;

      // WARN
      if (commandName === "warn") {
        const user = interaction.options.getUser("member");
        const reason = interaction.options.getString("reason");
        const member = await guild.members.fetch(user.id).catch(() => null);

        if (!member) {
          return safeReply(interaction, "That member is not in this server.");
        }

        if (user.id === interaction.user.id || user.bot) {
          return safeReply(interaction, "You cannot warn yourself or a bot.");
        }

        if (member.permissions.has(PermissionFlagsBits.Administrator)) {
          return safeReply(interaction, "This command cannot warn an administrator.");
        }

        const key = `${guild.id}:${user.id}`;
        data.warnings[key] ||= [];

        data.warnings[key].push({
          reason,
          moderator: interaction.user.id,
          at: Date.now()
        });

        await saveData();

        try {
          await user.send({
            embeds: [
              makeEmbed(
                "PRIZEN Warning",
                `You received a warning in **${guild.name}**.\nReason: ${reason}`,
                COLORS.red
              )
            ]
          });
        } catch {}

        await logToGuild(
          guild,
          `Warning: ${user.tag} (${user.id})\n` +
          `Moderator: ${interaction.user.tag}\nReason: ${reason}\n` +
          `Total recorded: ${data.warnings[key].length}`
        );

        await safeReply(
          interaction,
          `Warned ${user.tag}. Total recorded warnings: ${data.warnings[key].length}.`
        );
        return;
      }

      // TIMEOUT
      if (commandName === "timeout") {
        const user = interaction.options.getUser("member");
        const minutes = interaction.options.getInteger("minutes");
        const reason = interaction.options.getString("reason") ||
          "No reason supplied";

        const member = await guild.members.fetch(user.id).catch(() => null);

        if (!member) {
          return safeReply(interaction, "That member is not in this server.");
        }

        if (
          user.id === interaction.user.id ||
          user.id === client.user.id ||
          member.permissions.has(PermissionFlagsBits.Administrator)
        ) {
          return safeReply(
            interaction,
            "You cannot timeout yourself, the bot, or an administrator."
          );
        }

        if (!member.moderatable) {
          return safeReply(
            interaction,
            "I cannot timeout that member. Check my Moderate Members permission and role position."
          );
        }

        await member.timeout(minutes * 60 * 1000, reason);

        await logToGuild(
          guild,
          `Timeout: ${user.tag}\nDuration: ${minutes} minutes\n` +
          `Moderator: ${interaction.user.tag}\nReason: ${reason}`
        );

        await safeReply(interaction, `Timed out ${user.tag} for ${minutes} minute(s).`);
        return;
      }

      // PURGE
      if (commandName === "purge") {
        if (!channel || channel.type !== ChannelType.GuildText) {
          return safeReply(interaction, "This command requires a server text channel.");
        }

        const amount = interaction.options.getInteger("amount");

        await interaction.deferReply({ ephemeral: true });

        try {
          const deleted = await channel.bulkDelete(amount, true);

          await interaction.editReply(
            `Deleted ${deleted.size} recent message(s). Messages older than 14 days cannot be bulk-deleted.`
          );
        } catch (error) {
          console.error("Purge failed:", error);

          await interaction.editReply(
            "I could not delete those messages. Check my Manage Messages permission."
          );
        }
        return;
      }

      // LOCK / UNLOCK
      if (commandName === "lock" || commandName === "unlock") {
        if (!channel || !channel.isTextBased() || !channel.permissionOverwrites) {
          return safeReply(interaction, "Use this command in a server text channel.");
        }

        const shouldLock = commandName === "lock";

        await channel.permissionOverwrites.edit(
          guild.roles.everyone,
          { SendMessages: shouldLock ? false : null }
        );

        if (shouldLock) {
          data.locks[channel.id] = {
            guildId: guild.id,
            channelId: channel.id,
            lockedAt: Date.now(),
            moderatorId: interaction.user.id
          };
        } else {
          delete data.locks[channel.id];
        }

        await saveData();

        await interaction.reply(
          shouldLock
            ? "This channel is locked for @everyone."
            : "The @everyone message restriction has been removed."
        );

        await logToGuild(
          guild,
          `${shouldLock ? "Locked" : "Unlocked"} ${channel} by ${interaction.user.tag}.`
        );
        return;
      }

      // RAID MODE
      if (commandName === "raidmode") {
        const enabled = !isRaidMode(guild.id);

        data.raidModeGuilds = enabled
          ? [...new Set([...data.raidModeGuilds, guild.id])]
          : data.raidModeGuilds.filter(id => id !== guild.id);

        await saveData();

        await safeReply(
          interaction,
          enabled
            ? "Raid mode enabled. New-member joins will be monitored more strictly."
            : "Raid mode disabled. Standard monitoring remains active."
        );

        await logToGuild(
          guild,
          `Raid mode ${enabled ? "ENABLED" : "DISABLED"} by ${interaction.user.tag}.`
        );
        return;
      }

      // GIVEAWAY
      if (commandName === "giveaway") {
        const prize = interaction.options.getString("prize");
        const minutes = interaction.options.getInteger("minutes");

        const id =
          `${guild.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

        const giveaway = {
          guildId: guild.id,
          channelId: channel.id,
          messageId: null,
          hostId: interaction.user.id,
          prize,
          endAt: Date.now() + minutes * 60_000,
          entries: {},
          ended: false,
          winnerId: null,
          resultPosted: false
        };

        await interaction.deferReply();

        const message = await interaction.editReply({
          embeds: [giveawayEmbed(giveaway)],
          components: [giveawayRow(id)],
          fetchReply: true,
          allowedMentions: { parse: [] }
        });

        giveaway.messageId = message.id;
        data.giveaways[id] = giveaway;

        await saveData();
        scheduleGiveaway(id);

        await logToGuild(
          guild,
          `Giveaway started by ${interaction.user.tag}: **${prize}**.`
        );
        return;
      }

      // TICKET PANEL
      if (commandName === "ticket-panel") {
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId("prizen_ticket_open")
            .setLabel("Open Support Ticket")
            .setStyle(ButtonStyle.Primary)
        );

        await interaction.reply({
          embeds: [
            makeEmbed(
              "PRIZEN Support",
              "Need help? Open a private support ticket below. Explain your issue clearly and a staff member will respond when available."
            )
          ],
          components: [row]
        });
        return;
      }

      // TICKET CLOSE
      if (commandName === "ticket-close") {
        if (
          !channel ||
          channel.type !== ChannelType.GuildText ||
          !channel.name.startsWith("ticket-")
        ) {
          return safeReply(
            interaction,
            "This command can only be used inside a ticket channel."
          );
        }

        return closeTicket(interaction, channel);
      }
    }

    // ====================================
    // BUTTONS
    // ====================================

    if (interaction.isButton()) {
      // GIVEAWAY ENTRY
      if (interaction.customId.startsWith("prizen_enter:")) {
        const id = interaction.customId.slice("prizen_enter:".length);
        const giveaway = data.giveaways[id];

        if (
          !giveaway ||
          giveaway.ended ||
          giveaway.endAt <= Date.now()
        ) {
          return safeReply(interaction, "This giveaway has ended.");
        }

        if (interaction.guildId !== giveaway.guildId) {
          return safeReply(interaction, "This giveaway is not in this server.");
        }

        if (giveaway.entries?.[interaction.user.id]) {
          return safeReply(interaction, "You have already entered this giveaway.");
        }

        giveaway.entries ||= {};
        giveaway.entries[interaction.user.id] = Date.now();

        await saveData();
        await safeReply(interaction, "You're entered! Good luck.");

        try {
          await interaction.message.edit({
            embeds: [giveawayEmbed(giveaway)],
            components: [giveawayRow(id)],
            allowedMentions: { parse: [] }
          });
        } catch (error) {
          console.error("Could not update giveaway entries:", error.message);
        }
        return;
      }

      // OPEN TICKET
      if (interaction.customId === "prizen_ticket_open") {
        const guild = interaction.guild;

        if (!guild) {
          return safeReply(interaction, "Use this button in the PRIZEN server.");
        }

        const existing = guild.channels.cache.find(
          c =>
            c.type === ChannelType.GuildText &&
            c.name === `ticket-${interaction.user.id}`
        );

        if (existing) {
          return safeReply(interaction, `You already have a ticket: ${existing}`);
        }

        await interaction.deferReply({ ephemeral: true });

        const overwrites = [
          {
            id: guild.roles.everyone.id,
            deny: [PermissionFlagsBits.ViewChannel]
          },
          {
            id: interaction.user.id,
            allow: [
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.SendMessages,
              PermissionFlagsBits.ReadMessageHistory
            ]
          },
          {
            id: client.user.id,
            allow: [
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.SendMessages,
              PermissionFlagsBits.ReadMessageHistory,
              PermissionFlagsBits.ManageChannels
            ]
          }
        ];

        if (STAFF_ROLE_ID) {
          const staffRole = await guild.roles.fetch(STAFF_ROLE_ID).catch(() => null);

          if (staffRole) {
            overwrites.push({
              id: staffRole.id,
              allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.SendMessages,
                PermissionFlagsBits.ReadMessageHistory
              ]
            });
          }
        }

        try {
          const ticket = await guild.channels.create({
            name: `ticket-${interaction.user.id}`,
            type: ChannelType.GuildText,
            topic: `PRIZEN_OWNER:${interaction.user.id}`,
            permissionOverwrites: overwrites,
            reason: `Support ticket opened by ${interaction.user.tag}`
          });

          data.tickets[ticket.id] = {
            ownerId: interaction.user.id,
            guildId: guild.id,
            channelId: ticket.id,
            openedAt: Date.now()
          };

          await saveData();

          await ticket.send({
            content: `${interaction.user}${STAFF_ROLE_ID ? ` <@&${STAFF_ROLE_ID}>` : ""}`,
            embeds: [
              makeEmbed(
                "PRIZEN Support Ticket",
                "Describe the issue you need help with. A staff member will respond when available."
              )
            ],
            components: [ticketCloseRow()],
            allowedMentions: {
              users: [interaction.user.id],
              roles: STAFF_ROLE_ID ? [STAFF_ROLE_ID] : []
            }
          });

          await interaction.editReply(`Your private ticket is ready: ${ticket}`);

          await logToGuild(
            guild,
            `Ticket opened by ${interaction.user.tag}: ${ticket}`
          );
        } catch (error) {
          console.error("Ticket creation failed:", error);

          await interaction.editReply(
            "I couldn't create the ticket. Check my Manage Channels permission and the configured staff role."
          );
        }
        return;
      }

      // CLOSE TICKET BUTTON
      if (interaction.customId === "prizen_ticket_close") {
        const channel = interaction.channel;

        if (
          !channel ||
          channel.type !== ChannelType.GuildText ||
          !channel.name.startsWith("ticket-")
        ) {
          return safeReply(
            interaction,
            "This button only works in a ticket channel."
          );
        }

        return closeTicket(interaction, channel);
      }
    }
  } catch (error) {
    console.error("Interaction error:", error);

    await safeReply(
      interaction,
      "Something went wrong. Check the FadeHost console for the error details."
    );
  }
});

// ========================================
// WELCOME + ANTI-RAID JOIN MONITOR
// ========================================

client.on(Events.GuildMemberAdd, async member => {
  try {
    const guild = member.guild;
    const now = Date.now();

    const joins = (joinTracker.get(guild.id) || [])
      .filter(time => now - time < 20_000);

    joins.push(now);
    joinTracker.set(guild.id, joins);

    const raidMode = isRaidMode(guild.id);

    if (joins.length >= 8) {
      await logToGuild(
        guild,
        `Possible join raid: ${joins.length} members joined in 20 seconds. ` +
        `Raid mode is ${raidMode ? "ON" : "OFF"}. Please review the joins.`
      );
    }

    if (raidMode) {
      await logToGuild(
        guild,
        `Raid mode: new member joined — ${member.user.tag} (${member.id}).`
      );
    }

    const welcome = guild.channels.cache.find(
      c => c.name === "welcome" && c.type === ChannelType.GuildText
    );

    if (welcome) {
      await welcome.send({
        embeds: [
          makeEmbed(
            "Welcome to PRIZEN",
            `Welcome ${member}!\n\nRead the server rules, meet the community, and check out the gaming and rewards channels.`,
            COLORS.purple
          )
        ],
        allowedMentions: { users: [member.id] }
      });
    }
  } catch (error) {
    console.error("Welcome or join monitor failed:", error.message);
  }
});

// ========================================
// ANTI-SPAM
// ========================================

client.on(Events.MessageCreate, async message => {
  try {
    if (!message.guild || message.author.bot || !message.member) return;

    const member = message.member;

    if (
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageMessages) ||
      (STAFF_ROLE_ID && member.roles.cache.has(STAFF_ROLE_ID))
    ) {
      return;
    }

    const now = Date.now();
    const key = `${message.guild.id}:${message.author.id}`;

    const entry = spamTracker.get(key) || {
      recent: [],
      lastContent: "",
      duplicates: 0,
      lastActionAt: 0
    };

    entry.recent = entry.recent.filter(time => now - time < 7_000);
    entry.recent.push(now);

    if (message.content && message.content === entry.lastContent) {
      entry.duplicates++;
    } else {
      entry.duplicates = 0;
    }

    entry.lastContent = message.content;
    spamTracker.set(key, entry);

    const tooManyMessages = entry.recent.length >= 6;
    const duplicateSpam = entry.duplicates >= 3;
    const mentionSpam = message.mentions.users.size >= 6;

    if (!tooManyMessages && !duplicateSpam && !mentionSpam) return;

    if (now - entry.lastActionAt < 60_000) return;
    entry.lastActionAt = now;

    try {
      await message.delete();
    } catch {}

    let reason = "message flood";

    if (duplicateSpam) reason = "repeated duplicate messages";
    if (mentionSpam) reason = "excessive user mentions";

    await logToGuild(
      message.guild,
      `Anti-spam action: ${message.author.tag} (${message.author.id})\n` +
      `Reason: ${reason}\nChannel: ${message.channel}`
    );

    if (member.moderatable) {
      try {
        await member.timeout(60_000, `PRIZEN anti-spam: ${reason}`);
      } catch (error) {
        console.error("Anti-spam timeout failed:", error.message);
      }
    }

    try {
      await message.channel.send({
        content: `${message.author}, slow down. Anti-spam protection detected repeated or excessive messages.`,
        allowedMentions: { users: [message.author.id] }
      });
    } catch {}
  } catch (error) {
    console.error("Anti-spam handler failed:", error.message);
  }
});

// ========================================
// SUSPICIOUS MESSAGE FLAGGING
// ========================================

client.on(Events.MessageCreate, async message => {
  try {
    if (!message.guild || message.author.bot) return;

    const content = message.content.toLowerCase();

    const suspiciousPatterns = [
      /free nitro/,
      /claim your nitro/,
      /steam gift/,
      /airdrop/,
      /verify your account/,
      /discord-nitro/
    ];

    if (!suspiciousPatterns.some(pattern => pattern.test(content))) return;

    await logToGuild(
      message.guild,
      `Review flagged message\n` +
      `Author: ${message.author.tag} (${message.author.id})\n` +
      `Channel: ${message.channel}\n` +
      `Message: ${message.content.slice(0, 700)}`
    );
  } catch (error) {
    console.error("Suspicious-message scan failed:", error.message);
  }
});

// ========================================
// LOGIN
// ========================================

client.login(TOKEN).catch(error => {
  console.error("Bot login failed. Check BOT_TOKEN and FadeHost environment variables.");
  console.error(error.message);
  process.exit(1);
});
