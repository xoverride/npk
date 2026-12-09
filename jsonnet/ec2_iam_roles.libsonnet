{ roles(apiName):: {
	"resource": {
		"aws_iam_instance_profile": {
			"npk_node": {
				"name_prefix": "npk_node_profile_",
				"role": "${aws_iam_role.npk_instance_role.name}"
			},
			// Benchmark instances use a DEDICATED profile so they are IAM-isolated from
			// campaign data: this role can touch benchmarks/* and the tool bucket, but NOT
			// any */campaigns/* path. Campaign nodes keep npk_node (no benchmarks/* access).
			"npk_benchmark_node": {
				"name_prefix": "npk_benchmark_profile_",
				"role": "${aws_iam_role.npk_benchmark_role.name}"
			}
		},
		"aws_iam_role": {
			"npk_instance_role": {
				"name_prefix": "npk_instance_role_",
				"description": "NPK Node Instance Profile",
				"assume_role_policy": '{"Version": "2012-10-17","Statement": [{
					"Effect": "Allow","Principal": {"Service": ["ec2.amazonaws.com"]},
					"Action": "sts:AssumeRole"
				}]}'
			},
			"npk_fleet_role": {
				"name_prefix": "npk_fleet_role_",
				"description": "NPK Node Fleet Profile",
				"assume_role_policy": '{"Version": "2012-10-17","Statement": [{
					"Effect": "Allow","Principal": {"Service": ["spotfleet.amazonaws.com"]},
					"Action": "sts:AssumeRole"
				}]}'
			},
			"npk_benchmark_role": {
				"name_prefix": "npk_benchmark_role_",
				"description": "NPK Benchmark Instance Profile (isolated from campaign data)",
				"assume_role_policy": '{"Version": "2012-10-17","Statement": [{
					"Effect": "Allow","Principal": {"Service": ["ec2.amazonaws.com"]},
					"Action": "sts:AssumeRole"
				}]}'
			}
		},
		"aws_iam_role_policy": {
			"npk_instance_role": {
				"name_prefix": "npk_instance_role_policy_",
				"role": "${aws_iam_role.npk_instance_role.id}",
				"policy": "${data.aws_iam_policy_document.npk_instance_role.json}"
			},
			"npk_benchmark_role": {
				"name_prefix": "npk_benchmark_role_policy_",
				"role": "${aws_iam_role.npk_benchmark_role.id}",
				"policy": "${data.aws_iam_policy_document.npk_benchmark_role.json}"
			},
			"npk_fleet_role": {
				"name_prefix": "npk_fleet_role_policy_",
				"role": "${aws_iam_role.npk_fleet_role.id}",
				"policy": '{"Version": "2012-10-17","Statement": [
					{"Effect": "Allow","Action": [
						"ec2:DescribeImages",
						"ec2:DescribeSubnets",
						"ec2:RequestSpotInstances",
						"ec2:TerminateInstances",
						"ec2:DescribeInstanceStatus",
						"ec2:CreateTags"
					],"Resource": ["*"]},
					{"Effect": "Allow","Action": "iam:PassRole",
					"Condition": {"StringEquals": {"iam:PassedToService": [
						"ec2.amazonaws.com",
						"ec2.amazonaws.com.cn"
					]}},"Resource": ["*"]},
					{"Effect": "Allow","Action": [
						"elasticloadbalancing:RegisterInstancesWithLoadBalancer"
					],"Resource": ["arn:aws:elasticloadbalancing:*:*:loadbalancer/*"]},
					{"Effect": "Allow","Action": [
						"elasticloadbalancing:RegisterTargets"
					],"Resource": ["*"]}
				]}'
			}
		},
		"aws_iam_role_policy_attachment": {
			"npk_instance_role_attach_ssm": {
				"role": "${aws_iam_role.npk_instance_role.id}",
				"policy_arn": "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
			},
			"npk_instance_role_attach_cloudwatch": {
				"role": "${aws_iam_role.npk_instance_role.id}",
				"policy_arn": "arn:aws:iam::aws:policy/CloudWatchAgentServerPolicy"
			},
			// Benchmark role needs SSM (flush-on-interruption sends `bash /root/flush.sh`
			// via SSM) and CloudWatch, same as the node role.
			"npk_benchmark_role_attach_ssm": {
				"role": "${aws_iam_role.npk_benchmark_role.id}",
				"policy_arn": "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
			},
			"npk_benchmark_role_attach_cloudwatch": {
				"role": "${aws_iam_role.npk_benchmark_role.id}",
				"policy_arn": "arn:aws:iam::aws:policy/CloudWatchAgentServerPolicy"
			}
		}
	},
	data: {
		"aws_iam_policy_document": {
			"npk_instance_role": {

				statement: [{
					"sid": "1",
					"actions": [
						"ec2:DescribeTags",
						"ec2:DescribeSpotFleetInstances"
					],
					"resources": ["*"]
				}, {
					"sid": "2",
					"actions": [
						"s3:GetObject"
					],
					"resources": [
						"arn:aws:s3:::npk-dictionary-*"
					]
				}, {
					"sid": "3",
					"actions": [
						"s3:GetObject"
					],
					"resources": [
						"${aws_s3_bucket.user_data.arn}/*/campaigns/*/manifest.json",
						"${aws_s3_bucket.user_data.arn}/*/campaigns/*/potfiles/*",
						"${aws_s3_bucket.user_data.arn}/*/campaigns/*/restore/*"
					]
				}, {
					"sid": "4",
					"actions": [
						"s3:PutObject"
					],
					"resources": [
						"${aws_s3_bucket.user_data.arn}/*/campaigns/*/potfiles/*",
						"${aws_s3_bucket.user_data.arn}/*/campaigns/*/restore/*"
					]
				}, {
					"sid": "5",
					"actions": [
						"s3:ListBucket"
					],
					"resources": [
						"${aws_s3_bucket.user_data.arn}",
						"arn:aws:s3:::ec2-amd-linux-drivers"
					],
					"condition": {
						"test": "StringLike",
						"variable": "s3:prefix",
						"values": [
							"*/campaigns/*/potfiles/*",
							"*/campaigns/*/restore/*"
						]
					}
				}, {
					"sid": "6",
					"actions": [
						"execute-api:Invoke"
					],
					"resources": [
						"${aws_api_gateway_deployment.%s.execution_arn}*/statusreport/*" % apiName
					]
				}, {
					"sid": "7",
					"actions": [
						"s3:PutObject"
					],
					"resources": [
						"${aws_s3_bucket.logs.arn}/instance-logs/*"
					]
				}]
			},
			// Dedicated benchmark instance policy: tool downloads, benchmark result
			// read/write/list, and logs. Deliberately has NO access to any */campaigns/*
			// path, so a benchmark instance is IAM-isolated from campaign data (and the
			// campaign node role no longer has benchmarks/* access either).
			"npk_benchmark_role": {

				statement: [{
					"sid": "1",
					"actions": [
						"ec2:DescribeTags",
						"ec2:DescribeSpotFleetInstances"
					],
					"resources": ["*"]
				}, {
					// Tools + wordlist inputs (components-v3/*) live in the dictionary bucket.
					"sid": "2",
					"actions": [
						"s3:GetObject"
					],
					"resources": [
						"arn:aws:s3:::npk-dictionary-*"
					]
				}, {
					// Benchmark results: resume-read + per-minute sync write.
					"sid": "3",
					"actions": [
						"s3:GetObject",
						"s3:PutObject"
					],
					"resources": [
						"${aws_s3_bucket.user_data.arn}/benchmarks/*"
					]
				}, {
					// `aws s3 sync` and resume-read list the destination prefix first
					// (ListObjectsV2); without this the sync fails AccessDenied and nothing
					// is uploaded (the || true guards hide it).
					"sid": "4",
					"actions": [
						"s3:ListBucket"
					],
					"resources": [
						"${aws_s3_bucket.user_data.arn}"
					],
					"condition": {
						"test": "StringLike",
						"variable": "s3:prefix",
						"values": [
							"benchmarks/*"
						]
					}
				}, {
					"sid": "5",
					"actions": [
						"s3:PutObject"
					],
					"resources": [
						"${aws_s3_bucket.logs.arn}/instance-logs/*"
					]
				}]
			}
		}
	}
}}
