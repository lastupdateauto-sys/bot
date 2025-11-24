process.on('unhandledRejection', error => console.log(error));
process.on('uncaughtException', error => console.log(error));

const fs = require('fs-extra');
const path = require('path');
const express = require('express');
const app = express();
const bodyParser = require('body-parser');
const axios = require("axios");
const { login } = require('@dongdev/fca-unofficial');

// ========== LOAD GOATBOT MODULES ========== //
const log = require('./logger/log.js');
const utils = require('./utils.js');

// ========== INITIALIZE GLOBAL GOATBOT ========== //
const dirConfig = path.normalize(`${__dirname}/config.json`);
const dirConfigCommands = path.normalize(`${__dirname}/configCommands.json`);

function validJSON(pathDir) {
	try {
		if (!fs.existsSync(pathDir))
			throw new Error(`File "${pathDir}" not found`);
		JSON.parse(fs.readFileSync(pathDir, 'utf8'));
		return true;
	}
	catch (err) {
		throw new Error(err.message);
	}
}

for (const pathDir of [dirConfig, dirConfigCommands]) {
	try {
		validJSON(pathDir);
	}
	catch (err) {
		log.error("CONFIG", `Invalid JSON file "${pathDir.replace(__dirname, "")}":\n${err.message}`);
		process.exit(0);
	}
}

const config = require(dirConfig);
const configCommands = require(dirConfigCommands);

global.GoatBot = {
	startTime: Date.now() - process.uptime() * 1000,
	commands: new Map(),
	eventCommands: new Map(),
	commandFilesPath: [],
	eventCommandsFilesPath: [],
	aliases: new Map(),
	onFirstChat: [],
	onChat: [],
	onEvent: [],
	onReply: new Map(),
	onReaction: new Map(),
	onAnyEvent: [],
	config,
	configCommands,
	envCommands: {},
	envEvents: {},
	envGlobal: {},
	reLoginBot: function () { },
	Listening: null,
	oldListening: [],
	callbackListenTime: {},
	storage5Message: [],
	fcaApi: null,
	botID: null
};

global.db = {
	allThreadData: [],
	allUserData: [],
	allDashBoardData: [],
	allGlobalData: [],
	threadModel: null,
	userModel: null,
	dashboardModel: null,
	globalModel: null,
	threadsData: null,
	usersData: null,
	dashBoardData: null,
	globalData: null,
	receivedTheFirstMessage: {}
};

global.client = {
	dirConfig,
	dirConfigCommands,
	countDown: {},
	cache: {},
	database: {
		creatingThreadData: [],
		creatingUserData: [],
		creatingDashBoardData: [],
		creatingGlobalData: []
	},
	commandBanned: {}
};

global.utils = utils;
global.temp = {
	createThreadData: [],
	createUserData: [],
	createSingleData: [],
	oldApiMessages: {},
	contentFileEvent: {}
};

// ========== ACCOUNT MANAGER ========== //
const activeAccounts = new Map();

// ========== EXPRESS SERVER ========== //
app.use(express.static(path.join(__dirname, 'public')));
app.use(bodyParser.json());
app.use(express.json());

const routes = [
	{ path: '/', file: 'index.html' },
	{ path: '/step_by_step_guide', file: 'guide.html' },
	{ path: '/online_user', file: 'online.html' },
];

routes.forEach(route => {
	app.get(route.path, (req, res) => {
		res.sendFile(path.join(__dirname, 'public', route.file));
	});
});

app.get('/info', (req, res) => {
	const data = Array.from(activeAccounts.values()).map(account => ({
		name: account.name,
		profileUrl: account.profileUrl,
		thumbSrc: account.thumbSrc,
		time: account.time
	}));
	res.json(JSON.parse(JSON.stringify(data, null, 2)));
});

app.get('/commands', (req, res) => {
	const commands = [...global.GoatBot.commands.values()].map(({ config }) => config.name);
	const handleEvent = [...global.GoatBot.eventCommands.values()].map(({ config }) => config.name);
	res.json(JSON.parse(JSON.stringify({ commands, handleEvent }, null, 2)));
});

app.post('/login', async (req, res) => {
	const { state, commands, prefix, admin } = req.body;
	
	try {
		if (!state) {
			throw new Error('Missing app state data');
		}

		const cUser = state.find(item => item.key === 'c_user');
		if (!cUser) {
			return res.status(400).json({
				error: true,
				message: "Invalid appstate data"
			});
		}

		if (activeAccounts.has(cUser.value)) {
			return res.status(400).json({
				error: false,
				message: "User already logged in",
				user: activeAccounts.get(cUser.value)
			});
		}

		await accountLogin(state, commands, prefix, admin);
		res.status(200).json({
			success: true,
			message: 'Login successful'
		});
	}
	catch (error) {
		console.error(error);
		res.status(400).json({
			error: true,
			message: error.message
		});
	}
});

app.listen(5000, '0.0.0.0', () => {
	console.log(`Server is running at http://localhost:5000`);
});

// ========== ACCOUNT LOGIN FUNCTION ========== //
async function accountLogin(state, enableCommands = [], prefix, admins = []) {
	return new Promise(async (resolve, reject) => {
		try {
			// Initialize database first
			await initDatabase();

			login({ appState: state }, async (error, api) => {
				if (error) {
					reject(error);
					return;
				}

				const userid = await api.getCurrentUserID();

				try {
					const userInfo = await api.getUserInfo(userid);
					if (!userInfo || !userInfo[userid]) {
						throw new Error('Unable to get account info');
					}

					const { name, profileUrl, thumbSrc } = userInfo[userid];
					
					activeAccounts.set(userid, {
						name,
						profileUrl,
						thumbSrc,
						time: 0,
						api
					});

					const intervalId = setInterval(() => {
						const account = activeAccounts.get(userid);
						if (!account) {
							clearInterval(intervalId);
							return;
						}
						activeAccounts.set(userid, {
							...account,
							time: account.time + 1
						});
					}, 1000);

					// Set FCA options
					api.setOptions({
						listenEvents: config.fcaOption?.listenEvents !== false,
						logLevel: config.fcaOption?.logLevel || "silent",
						updatePresence: config.fcaOption?.updatePresence !== false,
						selfListen: config.fcaOption?.selfListen !== false,
						forceLogin: config.fcaOption?.forceLogin !== false,
						online: config.fcaOption?.online !== false,
						autoMarkDelivery: config.fcaOption?.autoMarkDelivery === true,
						autoMarkRead: config.fcaOption?.autoMarkRead === true
					});

					global.GoatBot.fcaApi = api;
					global.GoatBot.botID = userid;

					// Load scripts and handlers
					await loadScriptsAndHandlers(api);

					// Start listening
					const handlerAction = require('./bot/handler/handlerAction.js')(
						api, 
						global.db.threadModel, 
						global.db.userModel, 
						global.db.dashboardModel, 
						global.db.globalModel, 
						global.db.usersData, 
						global.db.threadsData, 
						global.db.dashBoardData, 
						global.db.globalData
					);

					api.listenMqtt(handlerAction);
					
					log.info('LOGIN', `Logged in as ${name} (${userid})`);
					resolve();
				}
				catch (err) {
					reject(err);
				}
			});
		}
		catch (err) {
			reject(err);
		}
	});
}

// ========== INITIALIZE DATABASE ========== //
async function initDatabase() {
	if (global.db.threadModel) return;

	const connectDB = require('./database/connectDB/connectSqlite.js');
	const { threadModel, userModel, dashBoardModel, globalModel, sequelize } = await connectDB();

	global.db.threadModel = threadModel;
	global.db.userModel = userModel;
	global.db.dashboardModel = dashBoardModel;
	global.db.globalModel = globalModel;

	const controllerData = require('./database/controller/index.js')({
		threadModel,
		userModel,
		dashBoardModel,
		globalModel,
		allThreadData: global.db.allThreadData,
		allUserData: global.db.allUserData,
		allDashBoardData: global.db.allDashBoardData,
		allGlobalData: global.db.allGlobalData
	});

	global.db.threadsData = controllerData.threadsData;
	global.db.usersData = controllerData.usersData;
	global.db.dashBoardData = controllerData.dashBoardData;
	global.db.globalData = controllerData.globalData;

	return { threadModel, userModel, dashBoardModel, globalModel };
}

// ========== LOAD SCRIPTS AND HANDLERS ========== //
async function loadScriptsAndHandlers(api) {
	if (global.GoatBot.commands.size > 0) return;

	const { threadModel, userModel, dashBoardModel, globalModel } = global.db;
	const { threadsData, usersData, dashBoardData, globalData } = global.db;

	function createLine(content) {
		return content ? `─────── ${content} ───────` : '──────────────────────';
	}

	const loadScripts = require('./bot/login/loadScripts.js');
	await loadScripts(api, threadModel, userModel, dashBoardModel, globalModel, threadsData, usersData, dashBoardData, globalData, createLine);
}

// ========== START MAIN ========== //
async function main() {
	console.log('Auto Bot with Goatbot Integration Started!');
}

main();
