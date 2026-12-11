'use strict';

const fs = require("fs");
const path = require("path");
const yargs = require("yargs");
const readline = require("readline");

const { exec } = require("child_process");
const { Sonnet } = require("@c6fc/sonnetry");
const { Jsonnet } = require("@hanazuki/node-jsonnet");
const { quotaCodeFor, familyKeyFor } = require("../lambda_functions/catalog/catalog_core");

const sonnetry = new Sonnet({
	renderPath: './render-npk',
	cleanBeforeRender: true
});

let computedQuotas;

async function deploy(skipInit, autoApprove) {

	let settings;
	const aws = sonnetry.aws;

	try {
		settings = JSON.parse(fs.readFileSync('./npk-settings.json'));
	} catch (e) {
		console.log(e);
		console.log("\n[!] Unable to open npk-settings.json. Does it exist?");
		return false;
	}

	const validatedSettings = {};

	// Check for invalid settings
	const allowedSettings = [
		'campaign_data_ttl',
		'campaign_max_price',
		'georestrictions',
		'route53Zone',
		'awsProfile',
		'criticalEventsSMS',
		'adminEmail',
		'sAMLMetadataFile',
		'sAMLMetadataUrl',
		'primaryRegion',
		'useRegions',
		'benchmarkAllocationStrategy',
		'campaignAllocationStrategy'
	];

	const badSettings = Object.keys(settings)
		.filter(e => allowedSettings.indexOf(e) < 0)
		.map(e => console.log(`[!] Invalid setting key [${e}] in npk-settings.json`));

	if (badSettings.length > 0) {
		console.log('[!] Fix your settings, then try again.');
		return false;
	}

	// Determine the route53 zone information.
	if (!!settings.route53Zone) {
		const route53 = new aws.Route53();
		let zone;

		try {
			zone = await route53.getHostedZone({
				Id: settings.route53Zone
			}).promise();

			validatedSettings.dnsBaseName = zone.HostedZone.Name.slice(0, -1)

			console.log("[+] Validated route53Zone");

		} catch(e) {
			console.log(`[!] Unable to retrieve hosted zone. ${e}`);
			return false;
		}
	}

	// Get AZ/Quota info
	Object.assign(validatedSettings, computedQuotas);

	const iam = new aws.IAM();

	try {
		await iam.getRole({
			RoleName: "AWSServiceRoleForEC2Spot"
		}).promise();
	} catch (e) {
		console.log(`[*] EC2 spot SLR is not present. Creating...`);

		try {
			await iam.createServiceLinkedRole({
				AWSServiceName: "spot.amazonaws.com"
			}).promise();
		} catch (e) {
			console.trace(e);
			console.log(`[!] Unable to create service linked role: ${e}`);
		}
	}

	try {
		await iam.getRole({
			RoleName: "AWSServiceRoleForEC2SpotFleet"
		}).promise();
	} catch (e) {
		console.log(`[*] EC2 spot fleet SLR is not present. Creating...`);

		try {
			await iam.createServiceLinkedRole({
				AWSServiceName: "spotfleet.amazonaws.com"
			}).promise();
		} catch (e) {
			console.trace(e);
			console.log(`[!] Unable to create service linked role: ${e}`);
		}
	}

	console.log("\n[*] All prerequisites finished. Generating infrastructure configurations.");

	Object.assign(validatedSettings, computedQuotas);

	sonnetry.export('validatedSettings', validatedSettings);

	try {
		await sonnetry.render('terraform.jsonnet');
	} catch (e) {
		console.trace(e);
		console.log(`\n[!] Failed to generate NPK configurations.`);
		return false;
	}

	sonnetry.write();

	console.log(`[+] Configurations updated successfully. Preparing to deploy.`);

	try {
		sonnetry.apply(skipInit, autoApprove);
	} catch (e) {
		console.trace(e);
		console.log('\n[!] Failed to apply configuration.')
		return false;
	}	

	return true;
}

async function getAZsWithQuota() {

	const aws = sonnetry.aws;

	const result = {};

	// Generate region list. AZ's are done later to only capture those with appropriate quotas.
	const ec2 = new aws.EC2({ region: "us-east-1" });
	let regions;

	try {
		regions = await ec2.describeRegions().promise();

		regions = regions.Regions
			.filter(r => ["opt-in-not-required", "opted-in"].indexOf(r.OptInStatus) > -1)
			.map(r => r.RegionName);

	} catch (e) {
		console.log(`[!] Unable to retrieve region list. ${e}`);
		return false;
	}

	result.providerRegions = regions;

	console.log("[+] Retrieved all active regions");

	// Discover GPU instance types live (same source of truth as the runtime catalog).
	// The type -> GPU family mapping is global, so one describeInstanceTypes call is
	// enough; the per-region offerings scan below gates where each type is available.
	const instanceTypesToGpu = {};

	try {
		let NextToken;

		do {
			const page = await ec2.describeInstanceTypes({
				Filters: [{ Name: 'instance-type', Values: ['g*', 'p*'] }],
				NextToken
			}).promise();

			page.InstanceTypes.forEach(it => {
				if (it.GpuInfo && it.GpuInfo.Gpus && it.GpuInfo.Gpus.length) {
					instanceTypesToGpu[it.InstanceType] = familyKeyFor(it.GpuInfo.Gpus[0]);
				}
			});

			NextToken = page.NextToken;
		} while (NextToken);
	} catch (e) {
		console.log(`[!] Unable to discover GPU instance types. ${e}`);
		return false;
	}

	console.log(`[+] Discovered ${Object.keys(instanceTypesToGpu).length} GPU instance types`);

	// Check quotas for all regions.
	const quotaCodes = [...new Set(Object.keys(instanceTypesToGpu).map(quotaCodeFor).filter(Boolean))];

	let maxQuota = 0;
	const regionQuotas = {};
	const quotaPromises = regions.reduce((quotas, region) => {
		const sq = new aws.ServiceQuotas({ region });

		quotaCodes.map(qc => {
			quotas.push(sq.getServiceQuota({
				ServiceCode: 'ec2',
				QuotaCode: qc
			}).promise().then((data) => {

				const q = data.Quota;
				if (q.Value > 0) {
					regionQuotas[region] ??= {};

					regionQuotas[region][q.QuotaCode] = q.Value;
					maxQuota = (q.Value > maxQuota) ? q.Value : maxQuota;
				}
			}).catch(e => {
				console.log(`[-] Unable to get quotas for ${region}, but this isn't fatal.`);
				regions = regions.filter(r => r != region);
			}));
		});

		return quotas;
	}, []);

	await Promise.all(quotaPromises);

	if (maxQuota == 0) {
		console.log("[!] You are permitted zero GPU spot instances across all types and regions.");
		console.log("You cannot proceed without increasing your limits.");
		console.log("-> A limit of at least 4 is required for minimal capacity.");
		console.log("-> A limit of 40 is required to use the largest instances.");

		return false;
	}

	result.quotas = regionQuotas;
	
	console.log("[+] Retrieved quotas.");

	const instanceAvailabilityInRegions = {};
	const offeringsPromises = regions.reduce((offerings, region) => {
		const ec2 = new aws.EC2({ region });

		offerings.push(ec2.describeInstanceTypeOfferings({
			LocationType: "availability-zone",
			Filters: [
				{
					Name: "instance-type",
					Values: Object.keys(instanceTypesToGpu)
				}
			]
		}).promise().then((data) => {
			data.InstanceTypeOfferings
				.map(offering => {
					const gpu = instanceTypesToGpu[offering.InstanceType];

					// Build up path
					instanceAvailabilityInRegions[gpu] ??= {};
					instanceAvailabilityInRegions[gpu][region] ??= {};
					instanceAvailabilityInRegions[gpu][region][offering.InstanceType] ??= [];
					instanceAvailabilityInRegions[gpu][region][offering.InstanceType].push(offering.Location);
				});
		}).catch(e => {
			console.log(`[-] Unable to get instance support for ${region}, but this isn't fatal.`);
			regions = regions.filter(r => r != region);
		}));

		return offerings;
	}, []);

	await Promise.all(offeringsPromises);

	result.familyRegions = instanceAvailabilityInRegions;

	console.log("[+] Retrieved per-region instance support.");

	// Retrieve availability zones for regions with appropriate quotas.
	const azs = {};
	const azPromises = Object.keys(regionQuotas).reduce((promises, region) => {
		const ec2 = new aws.EC2({ region });

		azs[region] = [];

		promises.push(ec2.describeAvailabilityZones().promise().then((data) => {
			data.AvailabilityZones
				.filter(a => a.State == "available")
				.filter(a => a.ZoneType == "availability-zone")
				.map(a => azs[region].push(a.ZoneName));
		}).catch(e => {
			console.log(`[-] Unable to get availability zones for ${region}, but this isn't fatal.`);
			regions = regions.filter(r => r != region);
		}));

		return promises;
	}, []);

	await Promise.all(azPromises);

	result.regions = azs;

	console.log("[+] Retrieved availability zones.");

	return result;	
}

async function configureInteractive() {

	const aws = sonnetry.aws;
	const inquirer = require('inquirer');

	let settings = {};
	if (fs.existsSync('npk-settings.json')) {
		settings = JSON.parse(fs.readFileSync('npk-settings.json'));
		console.log("[*] Loading existing settings.");
	}

	const ec2 = new aws.EC2();
	let regions = await ec2.describeRegions().promise()

	regions = regions.Regions
		.filter(e => e.OptInStatus != "not-opted-in")
		.map(e => e.RegionName)

	const route53 = new aws.Route53();
	let hostedZones = await route53.listHostedZones({
		MaxItems: "10"
	}).promise();

	if (hostedZones.HostedZones.isTruncated) {
		console.log("[!] You have too many Route53 Hosted Zones for interactive configurations. Sorry.");
		return false
	}

	hostedZones = hostedZones.HostedZones.map(e => Object.create({
		name: e.Name,
		value: e.Id.split('/')[2]
	}));
	hostedZones.unshift(new inquirer.Separator());
	hostedZones.unshift({
		name: "- None -",
		value: null
	});

	const questions = [{
			type: 'list',
			name: 'route53Zone',
			message: 'Use custom domain?',
			choices: hostedZones,
			default: settings.route53Zone ?? "- None -"
		}, {
			type: 'list',
			name: 'primaryRegion',
			message: 'Which region do you plan to use most?',
			choices: Object.keys(computedQuotas.regions),
			// choices: regions,
			default: settings.primaryRegion ?? "us-west-2"
		}, {
			type: 'checkbox',
			name: 'useRegions',
			message: 'Which regions would you like to use?',
			choices: Object.keys(computedQuotas.regions),
			default: settings.useRegions ?? Object.keys(computedQuotas.regions)
		}, {
			type: 'input',
			name: 'adminEmail',
			message: 'What is the admin user\'s email address?',
			default: settings.adminEmail ?? ""
		}, {
			type: 'input',
			name: 'campaign_max_price',
			message: 'Max campaign price in USD:',
			default: 50,
			filter(value) {
				return value / 1;
			}
		}, {
			type: 'confirm',
			name: 'deploy',
			message: 'NPK is configured. Deploy now?',
			default: true
		}];

	// Remove the Route53 question if there are no zones.
	if (hostedZones.length == 2) {
		questions.shift();
	}

	await drainStdin(0);

	const answers = await inquirer.prompt(questions);

	const deployNow = answers.deploy;
	delete answers.deploy;

	if (!answers.useRegions.includes(answers.primaryRegion)) {
		answers.useRegions.push(answers.primaryRegion);
	}

	fs.writeFileSync('npk-settings.json', JSON.stringify(Object.assign(settings, answers), null, '\t'));

	if (!deployNow) {
		console.log("[-] Exiting on user command. Use 'npm run deploy' to deploy");
		process.exit(0);
	}
}

function drainStdin(duration) {
	return new Promise((success, failure) => {
		const onData = function() {};
		const onEnd = function() {
			process.stdin.removeListener('data', onData);
			process.stdin.removeListener('end', onEnd);
			return success();
		};

		process.stdin.on('data', onData);
		process.stdin.on('end', onEnd);

		setTimeout(onEnd, duration);
	});
}

function checkAWSProfile() { 
	if (fs.existsSync('./npk-settings.json')) {
		const settings = JSON.parse(fs.readFileSync('./npk-settings.json'));
		if (!!settings.awsProfile && process.env.AWS_PROFILE != settings.awsProfile) {
			process.env.AWS_PROFILE = settings.awsProfile;
			console.log("[+] You were about to deploy to the wrong profile. I've corrected it for you.");
		}
	}

	return true;
}

async function initializeSettings(argv) { 
	await sonnetry.bootstrap('c6fc_npk');
	if (!fs.existsSync('./npk-settings.json')) {
		const settingsContent = await sonnetry.getArtifact('npk-settings');
		if (!!settingsContent) {
			fs.writeFileSync('./npk-settings.json', settingsContent.toString());
			console.log('[+] Retrieved NPK settings from Sonnetry');
		} else {
			const s3 = new sonnetry.aws.S3();
			let bootstrap_bucket = await sonnetry.getBootstrapBucket();

			try {
				const settings = await s3.getObject({
					Bucket: bootstrap_bucket,
					Key: 'sonnetry/c6fc_npk/npk-settings.json'
				}).promise();

				fs.writeFileSync('./npk-settings.json', settings.Body);

				console.log('[+] Retrieved npk-settings.json from Sonnetry');
			} catch (e) {
				console.log('[-] No settings file found in Sonnetry. Will save after deploying.');
			}
		}
	}

	if (argv.interactive || !fs.existsSync('./npk-settings.json')) {
		await configureInteractive();
	}

	const settings = JSON.parse(fs.readFileSync('./npk-settings.json'));

	// Get the persisted SAML Metadata File
	if (!!settings.sAMLMetadataFile) {
		if (!fs.existsSync(settings.sAMLMetadataFile)) {
			const sAMLMetadataFileContent = await sonnetry.getArtifact('sAMLMetadataFile');

			if (!!sAMLMetadataFileContent) {
				fs.mkdirSync(path.dirname(settings.sAMLMetadataFile), { recursive: true });
				fs.writeFileSync(settings.sAMLMetadataFile, sAMLMetadataFileContent.toString());
				console.log('[+] Retrieved SAML metadata file from Sonnetry');
			}
		}
	}

	return settings;
}

async function persistSettings(settings) {
	await sonnetry.putArtifact('npk-settings', JSON.stringify(settings));

	// Get the persisted SAML Metadata File
	if (!!settings.sAMLMetadataFile) {
		const sAMLMetadataFileContent = fs.readFileSync(settings.sAMLMetadataFile);
		await sonnetry.putArtifact('sAMLMetadataFile', sAMLMetadataFileContent);
		console.log('[+] SAML metadata file saved to Sonnetry');
	}

	console.log('[+] NPK settings saved to Sonnetry');
}

async function buildAndUploadComputeNode(aws) {
	const util = require('util');
	const execPromise = util.promisify(exec);

	console.log("\n================================================================================");
	console.log("[*] Building and uploading updated compute-node.7z with checkpoint/resume support");
	console.log("================================================================================\n");

	// Check if 7z is installed, try to install latest from GitHub if not
	let has7z = false;
	try {
		await execPromise('7z --help');
		has7z = true;
	} catch (e) {
		console.log("[*] 7z not found, attempting to download latest from GitHub...");

		try {
			// Get latest release
			const { stdout: releaseTag } = await execPromise('curl -s https://api.github.com/repos/ip7z/7zip/releases/latest | jq -r .tag_name');
			const version = releaseTag.trim().replace(/\./g, '');

			// Detect architecture
			const { stdout: arch } = await execPromise('uname -m');
			const archType = arch.trim() === 'aarch64' || arch.trim() === 'arm64' ? 'arm64' : 'x64';

			// Determine platform
			const { stdout: platform } = await execPromise('uname -s');
			const platformType = platform.trim().toLowerCase();

			let downloadUrl;
			if (platformType === 'darwin') {
				downloadUrl = `https://github.com/ip7z/7zip/releases/download/${releaseTag.trim()}/7z${version}-mac.tar.xz`;
			} else {
				downloadUrl = `https://github.com/ip7z/7zip/releases/download/${releaseTag.trim()}/7z${version}-linux-${archType}.tar.xz`;
			}

			console.log(`[*] Downloading 7-Zip ${releaseTag.trim()} for ${platformType}-${archType}...`);

			// Download and extract
			await execPromise(`curl -L -o /tmp/7z.tar.xz "${downloadUrl}"`);
			await execPromise('tar -xf /tmp/7z.tar.xz -C /tmp/');

			// Move to /usr/local/bin (may need sudo on Linux)
			try {
				await execPromise('sudo mv /tmp/7zz /usr/local/bin/7z && sudo chmod +x /usr/local/bin/7z');
			} catch (e) {
				// Try without sudo (macOS/user writable)
				await execPromise('mv /tmp/7zz /usr/local/bin/7z && chmod +x /usr/local/bin/7z');
			}

			await execPromise('rm -f /tmp/7z.tar.xz');
			console.log(`[+] Successfully installed 7-Zip ${releaseTag.trim()}`);
			has7z = true;
		} catch (installError) {
			console.log("[!] Failed to install 7-Zip from GitHub");
		}
	}

	if (!has7z) {
		console.log("[!] WARNING: 7z is not installed. Cannot build compute-node.7z");
		console.log("[!] Please install 7-Zip manually:");
		console.log("    - macOS: brew install p7zip");
		console.log("    - Linux: sudo yum install -y p7zip p7zip-plugins");
		console.log("    - Ubuntu/Debian: sudo apt-get install -y p7zip-full");
		console.log("    - Or download from: https://github.com/ip7z/7zip/releases");
		return false;
	}

	// Check if compute-node directory exists
	const computeNodePath = path.join(__dirname, '../tools/compute-node');
	if (!fs.existsSync(computeNodePath)) {
		console.log("[!] WARNING: compute-node directory not found at tools/compute-node/");
		console.log("[!] Skipping component build");
		return false;
	}

	console.log("[*] Building compute-node.7z from tools/compute-node/...");

	// Install dependencies
	try {
		console.log("[*] Installing compute-node dependencies...");
		await execPromise('npm install', { cwd: computeNodePath });
	} catch (e) {
		console.log("[-] Failed to install compute-node dependencies, but continuing...");
	}

	// Create components directory
	const componentsPath = path.join(__dirname, '../tools/components');
	if (!fs.existsSync(componentsPath)) {
		fs.mkdirSync(componentsPath, { recursive: true });
	}

	// Build the archive
	const archivePath = path.join(componentsPath, 'compute-node.7z');
	try {
		await execPromise(`7z a "${archivePath}" compute-node/`, { cwd: path.join(__dirname, '../tools') });
		console.log("[+] compute-node.7z built successfully");
	} catch (e) {
		console.log("[!] WARNING: Failed to build compute-node.7z");
		console.log("[!] Checkpoint/resume functionality may not work correctly");
		return false;
	}

	// Get dictionary bucket name
	let bucket = '';
	const s3 = new aws.S3();

	// Try reading from dictionaries.auto.tfvars
	const tfvarsPath = path.join(__dirname, '../terraform/dictionaries.auto.tfvars');
	if (fs.existsSync(tfvarsPath)) {
		const tfvarsContent = fs.readFileSync(tfvarsPath, 'utf8');
		const match = tfvarsContent.match(/dictionaryBucket\s*=\s*"([^"]+)"/);
		if (match) {
			bucket = match[1];
		}
	}

	// Fallback: search for npk-dictionary bucket
	if (!bucket) {
		try {
			const buckets = await s3.listBuckets().promise();
			const dictionaryBucket = buckets.Buckets.find(b => b.Name.includes('npk-dictionary'));
			if (dictionaryBucket) {
				bucket = dictionaryBucket.Name;
			}
		} catch (e) {
			console.log(`[-] Failed to list S3 buckets: ${e.message}`);
		}
	}

	if (!bucket) {
		console.log("[!] WARNING: Could not determine dictionary bucket name");
		console.log("[!] Please upload compute-node.7z manually:");
		console.log("    BUCKET=$(aws s3 ls | grep npk-dictionary | awk '{print $3}')");
		console.log(`    aws s3 cp "${archivePath}" s3://$BUCKET/components-v3/compute-node.7z`);
		return false;
	}

	// Upload to S3
	console.log(`[*] Uploading to s3://${bucket}/components-v3/compute-node.7z...`);
	try {
		const fileContent = fs.readFileSync(archivePath);
		await s3.putObject({
			Bucket: bucket,
			Key: 'components-v3/compute-node.7z',
			Body: fileContent
		}).promise();

		console.log("[+] Successfully uploaded updated compute-node.7z");
		console.log("[+] New EC2 instances will now use the updated code with checkpoint/resume support");

		// Verify upload
		const objects = await s3.listObjectsV2({
			Bucket: bucket,
			Prefix: 'components-v3/'
		}).promise();

		const uploaded = objects.Contents.find(obj => obj.Key === 'components-v3/compute-node.7z');
		if (uploaded) {
			console.log(`[+] Verified: compute-node.7z (${(uploaded.Size / 1024 / 1024).toFixed(2)} MB)`);
		}

	} catch (e) {
		console.log("[!] WARNING: Failed to upload compute-node.7z to S3");
		console.log(`[!] Error: ${e.message}`);
		console.log("[!] You may need to upload manually:");
		console.log(`    aws s3 cp "${archivePath}" s3://${bucket}/components-v3/compute-node.7z`);
		return false;
	} finally {
		// Clean up temporary file
		if (fs.existsSync(archivePath)) {
			fs.unlinkSync(archivePath);
		}
	}

	console.log("\n================================================================================");
	console.log("[+] Component build and upload complete!");
	console.log("================================================================================\n");

	return true;
}

function showHelloBanner() {
	console.log("***********************************************************");
	console.log(" Hello friend! Thanks for using NPK!");
	console.log("");
	console.log(" Need help, want to contribute, or want to brag about a win?");
	console.log(" Join us on Discord! [ https://discord.gg/w4G5k92czX ]");
	console.log("");
	console.log(" Sincerely, @c6fc");
	console.log("***********************************************************");
	console.log("");
}

function showHelpBanner() {
	console.log("[!] Deployment failed. If you're having trouble, hop in Discord for help.");
	console.log("--> NPK Official Discord: https://discord.gg/w4G5k92czX");
	console.log("");
	process.exit(1);
}

(async () => {

	yargs
		.usage("Syntax: $0 <command> [options]")
		.command("*", "Invalid command", (yargs) => {
			yargs
		}, (argv) => {
			console.log("[~] Invalid command.");
		})
		.command("deploy", "Deploys NPK", (yargs) => {
			return yargs.option('interactive', {
				alias: 'i',
				type: 'boolean',
				description: 'Configure NPK interactively before deployment.'
			}).option('skipInit', {
				alias: 's',
				type: 'boolean',
				description: 'Skip the Terraform Init phase. Useful for development.'
			}).option('autoApprove', {
				alias: 'y',
				type: 'boolean',
				description: 'Auto-approve Terraform changes. Useful for development.'
			});
		}, async (argv) => {

			showHelloBanner();
			checkAWSProfile();
			
			await sonnetry.auth();

			computedQuotas = await getAZsWithQuota();

			if (computedQuotas === false) {
				console.log(`[!] Unable to proceed.`);
				return false;
			}

			const settings = await initializeSettings(argv);

			if (!!settings?.useRegions) {
				Object.keys(computedQuotas.regions).map(r => { settings.useRegions.includes(r) || delete computedQuotas.regions[r] })
			}

			const success = await deploy(argv.skipInit, argv.autoApprove);

			if (!success) {
				showHelpBanner();
				return false;
			}

			await persistSettings(settings);

			// Build and upload updated compute-node.7z AFTER terraform completes
			// This ensures the upstream sync doesn't overwrite our local version
			const uploadSuccess = await buildAndUploadComputeNode(sonnetry.aws);

			if (!uploadSuccess) {
				console.log("\n[!] CRITICAL ERROR: Failed to build and upload compute-node.7z");
				console.log("[!] EC2 instances will NOT have checkpoint/resume support!");
				console.log("[!] Please fix the issue and run deployment again.");
				showHelpBanner();
				process.exit(1);
			}

			console.log("\n[+] NPK successfully deployed. Happy hunting.");

		})
		.command("destroy", "Removes NPK and destroys all resources", (yargs) => {
			return yargs.option('interactive', {
				alias: 'i',
				type: 'boolean',
				description: 'Configure NPK interactively before deployment.'
			}).option('skipInit', {
				alias: 's',
				type: 'boolean',
				description: 'Skip the Terraform Init phase. Useful for development.'
			}).option('autoApprove', {
				alias: 'y',
				type: 'boolean',
				description: 'Auto-approve Terraform changes. Useful for development.'
			});
		}, async (argv) => {

			showHelloBanner();
			checkAWSProfile();
			
			await sonnetry.auth();

			computedQuotas = await getAZsWithQuota();

			if (computedQuotas === false) {
				console.log(`[!] Unable to proceed.`);
				return false;
			}

			const settings = await initializeSettings(argv);

			if (!!settings?.useRegions) {
				Object.keys(computedQuotas.regions).map(r => { settings.useRegions.includes(r) || delete computedQuotas.regions[r] })
			}

			const success = await sonnetry.destroy(argv.skipInit, argv.autoApprove);

			if (!success) {
				showHelpBanner();
				return false;
			}

			await persistSettings(settings);

			console.log("\n[+] NPK successfully destroyed. Until next time, Mr. Wick.");
		})
		.showHelpOnFail(false)
		.help("help")
		.argv;
})();
