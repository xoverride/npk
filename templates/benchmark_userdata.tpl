#! /bin/bash

cd /root/

# Performance logging flag - set to 1 to enable, 0 to disable
PERF_LOGGING_ENABLED=1

# Trap handler for graceful shutdown - ensures logs are synced before termination
cleanup_and_sync_logs() {
    echo "[SHUTDOWN] ============================================"
    echo "[SHUTDOWN] Received termination signal, syncing logs to S3..."
    echo "[SHUTDOWN] ============================================"

    # Flush filesystem buffers
    sync
    sleep 2

    # Final log sync - ensure all output is uploaded
    # Check if the symlinked log file exists in /potfiles/ for regular sync to handle
    SYNC_CONDITIONS_MET=0
    if [ -n "$USERDATA" ] && [ -n "$USERDATAREGION" ] && [ -n "$ManifestPath" ] && [ -n "$INSTANCEID" ]; then
        if [ -f "/potfiles/$${INSTANCEID}-output.log" ] && [ -f /root/flush.sh ]; then
            bash /root/flush.sh || true
            echo "[SHUTDOWN] Logs synced successfully (including /potfiles/$${INSTANCEID}-output.log)"
            SYNC_CONDITIONS_MET=1
        else
            echo "[SHUTDOWN] Warning: /potfiles/$${INSTANCEID}-output.log or /root/flush.sh not found, falling back to direct upload"
        fi
    else
        echo "[SHUTDOWN] Regular log sync conditions not met"
    fi

    # Fallback: Upload cloud-init-output.log to npk-logs- bucket if regular sync didn't handle it
    if [ "$SYNC_CONDITIONS_MET" -eq 0 ]; then
        echo "[SHUTDOWN] Attempting fallback log upload to npk-logs- bucket..."
        # Variables injected from terraform: ${logsBucket} and ${userdataRegion}
         CLOUD_INIT_LOG="/var/log/cloud-init-output.log"
        if [ -n "$CLOUD_INIT_LOG" ]; then
            # Get instance ID with fallback
            UPLOAD_INSTANCE_ID="$${INSTANCEID}"
            if [ -z "$UPLOAD_INSTANCE_ID" ]; then
                UPLOAD_INSTANCE_ID="unknown-$(hostname)-$(date +%s)"
            fi
            TIMESTAMP=$(date -u +"%Y%m%d-%H%M%S")
            LOG_KEY="instance-logs/$${UPLOAD_INSTANCE_ID}/$${TIMESTAMP}-cloud-init-output.log"

            echo "[SHUTDOWN] Fallback: Uploading cloud-init log: $CLOUD_INIT_LOG -> s3://${logsBucket}/$${LOG_KEY}"
            aws --region ${userdataRegion} s3 cp "$CLOUD_INIT_LOG" "s3://${logsBucket}/$${LOG_KEY}" 2>&1 | tee -a /tmp/log-upload.log || echo "[SHUTDOWN] Warning: Fallback log upload failed"
        else
            echo "[SHUTDOWN] Warning: cloud-init-output.log not found for fallback upload"
        fi
    fi

    # Terminal self-report: this instance did NOT initiate its own shutdown — a
    # signal/interruption/watchdog did. Always needs-investigation. Guarded so it
    # can never trip the (already-running) ERR trap.
    write_run_status false "needs-investigation" "terminated by signal/interruption (SIGTERM/ERR/watchdog) - see cloud-init log" || true

    echo "[SHUTDOWN] Cleanup complete, exiting..."
    exit 0
}

# Writes a terminal status marker so NPK can tell a clean self-initiated shutdown
# ("all good" vs "needs-investigation") from a killed/interrupted instance.
# Args: $1 initiatedShutdown (true|false), $2 outcome, $3 reason. The key does NOT
# match the parser's result-file regex, so it is a no-op trigger for the speeds path
# and is picked up by the parser's dedicated status-marker branch instead.
write_run_status() {
    local initiated="$1" outcome="$2" reason="$3"
    # Resolve the aws binary ourselves: the trap can fire on an early interruption BEFORE
    # Crontab Setup assigns AWS_BIN, and that interrupted-early window is exactly the case
    # this marker must report. Fall back to PATH / the standard install path.
    local awsbin="$${AWS_BIN:-$(command -v aws 2>/dev/null || echo /usr/local/bin/aws)}"
    [ -n "$USERDATA" ] && [ -n "$S3PFX" ] && [ -x "$awsbin" ] || return 0
    local finished
    finished=$(date +%s)
    printf '{"instanceType":"%s","instanceId":"%s","initiatedShutdown":%s,"outcome":"%s","reason":"%s","finishedAt":%s}\n' \
        "$INSTANCE_TYPE" "$INSTANCEID" "$initiated" "$outcome" "$reason" "$finished" \
        | $awsbin --region $USERDATAREGION s3 cp - "s3://$USERDATA/$S3PFX/run-status.json" || true
}

# Register trap handlers for SIGTERM (termination) and SIGINT (Ctrl+C)
trap cleanup_and_sync_logs SIGTERM SIGINT ERR

# Performance logging setup
if [ "$PERF_LOGGING_ENABLED" = "1" ]; then
    START_TIME=$(date +%s)

    log_perf() {
        local task_name="$1"
        local status="$2"
        local current_time=$(date +%s)
        local elapsed=$((current_time - START_TIME))
        local timestamp=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
        echo "[PERF] $timestamp | $status | $task_name | $${elapsed}s"
    }

    log_perf "Node Provisioning Start" "START"
else
    log_perf() { :; }  # No-op function when disabled
fi

# Detect OS: Amazon Linux 2 vs Amazon Linux 2023
IS_AL2=false
IS_AL2023=false
if grep -q '^VERSION_ID="2"' /etc/os-release 2>/dev/null; then
	IS_AL2=true
	echo "[OS] Detected Amazon Linux 2"
elif grep -q '^VERSION_ID="2023"' /etc/os-release 2>/dev/null; then
	IS_AL2023=true
	echo "[OS] Detected Amazon Linux 2023"
else
	echo "[OS] Unknown OS, assuming AL2023 behavior"
	IS_AL2023=true
fi

# ---------------------------------------------------------------------------
# Benchmark-only boot script. Per-run values are injected by the benchmark
# launcher via token replacement; terraform injects the $${...} values.
# Everything is written to the ROOT volume: a benchmark instance has no block
# device mapping, so the instance-store format step from userdata.tpl is NOT used.
# NOTE: the ERR trap above exits on any failed command, so fallible commands
# below are guarded with `||` / `if`.
# ---------------------------------------------------------------------------

# Hard watchdog (secondary to the launcher's ValidUntil): halt after 350 min no matter what.
shutdown -h +350 "benchmark watchdog" || true

log_perf "Environment Setup" "START"
export USERDATA={{BUCKET}}
export USERDATAREGION=${userdataRegion}
export INSTANCE_TYPE={{INSTANCE_TYPE}}
S3PFX="{{S3_PREFIX}}"
S3PFX="$${S3PFX%/}"
export TOKEN=`curl -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 21600"`
export INSTANCEID=`wget "--header=X-aws-ec2-metadata-token: $TOKEN" -qO- http://169.254.169.254/latest/meta-data/instance-id`
export REGION=`wget "--header=X-aws-ec2-metadata-token: $TOKEN" -qO- http://169.254.169.254/latest/meta-data/placement/availability-zone | sed 's/.$//'`
# ManifestPath comes from the launcher token so the log sync targets the benchmark prefix.
export ManifestPath=$S3PFX
echo $ManifestPath > /root/manifestpath
export BUCKET=${dictionaryBucket}
export BUCKETREGION=${userdataRegion}
echo "Benchmarking $INSTANCE_TYPE; results to s3://$USERDATA/$S3PFX/ ; components from $BUCKET"
log_perf "Environment Setup" "DONE"

# Best-effort SSM agent (AL2 and AL2023 share the unit name). Must never trip the ERR trap.
systemctl enable --now amazon-ssm-agent 2>/dev/null || true

mkdir /potfiles

# Link the output file to potfiles
ln -s /var/log/cloud-init-output.log /potfiles/$${INSTANCEID}-output.log

log_perf "Crontab Setup" "START"
AWS_BIN=$(which aws 2>/dev/null || echo "/usr/local/bin/aws")
if [ ! -x "$AWS_BIN" ]; then
	echo "[!] WARNING: aws CLI not found at $AWS_BIN - cron sync will fail"
fi
# Single flush script used by cron, the shutdown trap and the final sync.
# Unquoted heredoc on purpose: cron has no env, so values are expanded NOW and baked in.
# Result files go to $ManifestPath/<file> (the SAME key the parser triggers on and the
# resume step reads), so the per-minute sync delivers continuous durability: partial
# results reach the parser every minute, not only at phase completion. The log goes under
# potfiles/ so it does NOT match the parser's result-key regex (it would be a no-op trigger).
cat > /root/flush.sh <<FLUSHEOF || true
#!/bin/bash
# Atomicity: the per-minute upload must never ship a results file ending mid-mode-chunk
# (a "* Hash-Mode N" header written, its "Speed.#" line not yet). hashcat streams each
# benchmark via "tee -a", so a cron tick mid-mode leaves a trailing header with no speed
# line, which the parser reads as empty and (used to) treat as a terminal failure.
# Fix: upload a copy trimmed to the LAST "Speed.#" line (= last COMPLETE mode) into a
# .flush temp, leaving the live /potfiles file whole so the resume greps still read every
# mode. Completed modes still reach the parser every minute (durability preserved); only
# the incomplete trailing chunk is withheld until its speed line lands. If no "Speed.#"
# line exists yet, the trimmed copy is empty (parser treats empty as "not ready", no-op).
for f in benchmark-results.txt wordlist-benchmark-results.txt; do
	if [ -f "/potfiles/\$f" ]; then
		awk 'match(\$0, /Speed\.#/){last=NR} {lines[NR]=\$0} END{for(i=1;i<=last;i++)print lines[i]}' "/potfiles/\$f" > "/potfiles/\$f.flush" 2>/dev/null || cp "/potfiles/\$f" "/potfiles/\$f.flush"
		$AWS_BIN --region $USERDATAREGION s3 cp "/potfiles/\$f.flush" "s3://$USERDATA/$ManifestPath/\$f" || true
	fi
done
$AWS_BIN --region $USERDATAREGION s3 cp "/potfiles/$INSTANCEID-output.log" "s3://$USERDATA/$ManifestPath/potfiles/$INSTANCEID-output.log" || true
FLUSHEOF
chmod +x /root/flush.sh || true
echo "* * * * * root bash /root/flush.sh" >> /etc/crontab
log_perf "Crontab Setup" "DONE"

log_perf "Driver and Package Installation" "START"
if [[ `lspci | grep AMD | wc -l` -gt 0 ]]; then
	aws s3 cp s3://$BUCKET/components-v3/epel.rpm .
	rpm -Uvh epel.rpm
	yum install -y jq opencl-amdgpu-pro
elif [[ "$IS_AL2023" == "true" ]]; then
	yum install -y cronie
	systemctl start crond.service
fi

if [[ "$IS_AL2023" == "true" ]]; then
	yum install -y --allowerasing jq curl tar xz
else
	yum install -y jq curl tar xz
fi
log_perf "Driver and Package Installation" "DONE"

log_perf "7-Zip Binary Download" "START"
# NOTE: 7-Zip tool is bootstrapped from the official ip7z GitHub release (same as userdata.tpl / the compute node), with a p7zip yum fallback. This is an accepted tool-bootstrap exception to the S3-only input rule; benchmark DATA inputs (hashstash/rockyou/rules) remain S3-only.
if ! command -v 7z &> /dev/null; then
	if [[ $(uname -m) == "aarch64" ]]; then
		SZ_ARCH=arm64
	else
		SZ_ARCH=x64
	fi
	LATEST_7Z_RELEASE=$(curl -s https://api.github.com/repos/ip7z/7zip/releases/latest | jq -r '.tag_name' 2>/dev/null)
	LATEST_7Z_VERSION=$(echo $LATEST_7Z_RELEASE | tr -d '.')
	if curl -L -o /tmp/7z.tar.xz "https://github.com/ip7z/7zip/releases/download/$LATEST_7Z_RELEASE/7z$${LATEST_7Z_VERSION}-linux-$${SZ_ARCH}.tar.xz" 2>/dev/null \
		&& tar -xf /tmp/7z.tar.xz -C /tmp/ 2>/dev/null && [ -f /tmp/7zz ]; then
		mv /tmp/7zz /usr/local/bin/7z
		chmod +x /usr/local/bin/7z
		ln -sf /usr/local/bin/7z /usr/local/bin/7za
	else
		echo "[!] 7-Zip download failed, falling back to p7zip"
		yum install -y p7zip p7zip-plugins 2>/dev/null || echo "[!] p7zip not available in repos"
		ln -sf $(which 7za) /usr/local/bin/7z 2>/dev/null || true
	fi
fi
log_perf "7-Zip Binary Download" "DONE"

log_perf "Hashcat Binary Download" "START"
if [[ `lspci | grep AMD | wc -l` -gt 0 ]]; then
	# Need to compile Hashcat for AL2's old GLIBC
	aws s3 cp s3://$BUCKET/components-v3/hashcat.al2.7z .
	aws s3 cp s3://$BUCKET/components-v3/maskprocessor.7z .
elif [[ $(uname -a | grep x86_64 | wc -l) -eq 1 ]]; then
	aws s3 cp s3://$BUCKET/components-v3/hashcat.7z .
	aws s3 cp s3://$BUCKET/components-v3/maskprocessor.7z .
else
	aws s3 cp s3://$BUCKET/components-v3/hashcat.arm64.7z .
	aws s3 cp s3://$BUCKET/components-v3/maskprocessor.arm64.7z .
fi
log_perf "Hashcat Binary Download" "DONE"

log_perf "Archive Extraction (hashcat, maskprocessor)" "START"
7z x hashcat*.7z && mv hashcat-*/ hashcat
7z x maskprocessor*.7z && mv maskprocessor-*/ maskprocessor
log_perf "Archive Extraction (hashcat, maskprocessor)" "DONE"

# ---------------------------------------------------------------------------
# 1) Mask benchmark (no external inputs)
# ---------------------------------------------------------------------------
log_perf "Mask Benchmark" "START"
MODES="{{MODES}}"
# Resume: pull back any results from a previous (interrupted) run of this prefix
aws --region $USERDATAREGION s3 cp "s3://$USERDATA/$S3PFX/benchmark-results.txt" /potfiles/benchmark-results.txt 2>/dev/null || true
if [ -z "$MODES" ]; then
	/root/hashcat/hashcat.bin -O -w 4 -b --benchmark-all | tee -a /potfiles/benchmark-results.txt || true
else
	for m in $MODES; do
		# Done-marker: "Hashmode: N - Name" (6.1.1, 7.x -b) or "* Hash-Mode N (Name)" (6.2.5+ --benchmark-all)
		if grep -Eq "^(Hashmode: |\* Hash-Mode )$${m} [-(]" /potfiles/benchmark-results.txt 2>/dev/null; then
			echo "[*] mode $m already measured, skipping"
			continue
		fi
		/root/hashcat/hashcat.bin -O -w 4 -b -m "$m" | tee -a /potfiles/benchmark-results.txt || echo "[!] mode $m not benchmarkable, skipping"
	done
fi
sync
aws --region $USERDATAREGION s3 cp /potfiles/benchmark-results.txt s3://$USERDATA/$S3PFX/benchmark-results.txt || echo "[!] mask results upload failed"
log_perf "Mask Benchmark" "DONE"

# ---------------------------------------------------------------------------
# 2) Wordlist benchmark. Inputs come ONLY from the project's own buckets:
#    - wordlist: wordlist/rockyou.7z   (dictionary bucket; .7z, extracted on-box)
#    - rules:    rules/OneRuleToRuleThemAll.7z  (dictionary bucket; .7z)
#    These are the SAME dictionary/rule objects a campaign uses (campaign layout:
#    wordlist/ + rules/), NOT flat components-v3 files. npk-maskprocessor.rule is
#    generated on-box. The target hashes (hashstash/<mode>) are GENERATED on-box
#    from hashcat's machine-readable `--hash-info --machine-readable` JSON — a
#    benchmark has no user-supplied hashes, so there is no external hashstash artifact.
#    If a wordlist/rule object is missing,
#    the whole wordlist portion is skipped (mask-only); no public-internet sources.
# ---------------------------------------------------------------------------
log_perf "Wordlist Benchmark Inputs" "START"
cd /root
mkdir -p /root/npk-wordlist /root/npk-rules /root/hashstash
WORDLIST_OK=1

# rockyou wordlist (wordlist/rockyou.7z -> npk-wordlist/rockyou.txt)
if aws --region $BUCKETREGION s3 cp s3://$BUCKET/wordlist/rockyou.7z /root/rockyou.7z ; then
	7z e -y -o/root/npk-wordlist /root/rockyou.7z > /dev/null || WORDLIST_OK=0
	# The archive member may not be literally rockyou.txt; normalize to a known name.
	[ -f /root/npk-wordlist/rockyou.txt ] || { f=$(ls -S /root/npk-wordlist/ 2>/dev/null | head -1 || true); [ -n "$f" ] && mv "/root/npk-wordlist/$f" /root/npk-wordlist/rockyou.txt; }
	rm -f /root/rockyou.7z
else
	echo "[!] wordlist/rockyou.7z not available"
	WORDLIST_OK=0
fi

# OneRuleToRuleThemAll rules (rules/OneRuleToRuleThemAll.7z -> npk-rules/OneRuleToRuleThemAll.rule)
if aws --region $BUCKETREGION s3 cp s3://$BUCKET/rules/OneRuleToRuleThemAll.7z /root/onerule.7z ; then
	7z e -y -o/root/npk-rules /root/onerule.7z > /dev/null || WORDLIST_OK=0
	[ -f /root/npk-rules/OneRuleToRuleThemAll.rule ] || { f=$(ls -S /root/npk-rules/*.rule 2>/dev/null | head -1 || true); [ -n "$f" ] && mv "$f" /root/npk-rules/OneRuleToRuleThemAll.rule; }
	rm -f /root/onerule.7z
else
	echo "[!] rules/OneRuleToRuleThemAll.7z not available"
	WORDLIST_OK=0
fi

# Representative mask rule (append two digits), generated the same way userdata.tpl does
/root/maskprocessor/mp64.bin -o /root/npk-rules/npk-maskprocessor.rule '$?d $?d' || WORDLIST_OK=0
echo : >> /root/npk-rules/npk-maskprocessor.rule

# Generate the target hashstash on-box: one example hash per candidate wordlist mode.
# A benchmark has no user hashes to crack, so we crack hashcat's OWN canonical example hash
# for each mode. We read it from hashcat's machine-readable JSON (`--hash-info
# --machine-readable`, keyed { "<mode>": { ..., "example_hash": "..." } }) and pull the named
# `.example_hash` field with jq. This is a maintained hashcat interface, so it survives
# version bumps — unlike scraping the human-formatted console text, whose layout (indent,
# dot-padding, the sibling Example.Hash.Format line) changes silently between releases and
# would leave every hashstash empty. jq is installed above. Modes with no example hash just
# get no hashstash/<m> file and are skipped by the sweep's existence guard below. This is
# on-box GENERATION, not an external data input.
HASHSTASH_MODES="{{WORDLIST_MODES}}"
[ -n "$HASHSTASH_MODES" ] || HASHSTASH_MODES="{{MODES}}"
for m in $HASHSTASH_MODES; do
	eh=$(./hashcat/hashcat.bin -m "$m" --hash-info --machine-readable 2>/dev/null \
		| grep -m1 -E '^\{' \
		| jq -r --arg m "$m" '.[$m].example_hash // empty' 2>/dev/null) || true
	if [ -n "$eh" ]; then
		printf '%s\n' "$eh" > "/root/hashstash/$m"
	fi
	[ -s "/root/hashstash/$m" ] || rm -f "/root/hashstash/$m"
done
log_perf "Wordlist Benchmark Inputs" "DONE"

if [[ $WORDLIST_OK -eq 1 ]]; then
	log_perf "Wordlist Benchmark" "START"
	# Resume: pull back any wordlist results from a previous run of this prefix
	aws --region $USERDATAREGION s3 cp "s3://$USERDATA/$S3PFX/wordlist-benchmark-results.txt" /potfiles/wordlist-benchmark-results.txt 2>/dev/null || true
	WLMODES="{{WORDLIST_MODES}}"
	WLLIST=""
	if [ -n "$WLMODES" ]; then
		for m in $WLMODES; do
			if [ -e "hashstash/$m" ]; then
				WLLIST="$WLLIST $m"
			fi
		done
	else
		WLLIST=$(ls hashstash 2>/dev/null) || true
	fi
	for m in $WLLIST; do
		if grep -Eq "^Hash\.Mode\.+: +$${m} " /potfiles/wordlist-benchmark-results.txt 2>/dev/null; then
			echo "[*] wordlist mode $m already measured, skipping"
			continue
		fi
		./hashcat/hashcat.bin -O -w 4 --keep-guessing --runtime 20 -m "$m" -a 0 -r npk-rules/npk-maskprocessor.rule -r npk-rules/OneRuleToRuleThemAll.rule "./hashstash/$m" ./npk-wordlist/rockyou.txt | grep -e Speed.# -e Hash.Mode | tee -a /potfiles/wordlist-benchmark-results.txt || true
	done
	sync
	aws --region $USERDATAREGION s3 cp /potfiles/wordlist-benchmark-results.txt s3://$USERDATA/$S3PFX/wordlist-benchmark-results.txt || echo "[!] wordlist results upload failed"
	log_perf "Wordlist Benchmark" "DONE"
	RUN_OUTCOME="ok"
	RUN_REASON="mask + wordlist benchmark complete"
else
	echo "[!] Wordlist inputs unavailable - skipping wordlist benchmark (mask-only; mask results already uploaded)"
	# A clean exit is still "needs-investigation": the wordlist sweep silently did not
	# run, which a human should see (otherwise mask-only looks identical to full success).
	RUN_OUTCOME="needs-investigation"
	RUN_REASON="mask-only: wordlist inputs unavailable (rockyou/OneRuleToRuleThemAll/hashstash)"
fi

echo "[*] Flushing logs to disk before final sync..."
sync
sleep 3

log_perf "Final S3 Sync" "START"
bash /root/flush.sh || true
log_perf "Final S3 Sync" "DONE"

# Terminal self-report: THIS instance initiated its own shutdown. Outcome is "ok"
# only if both mask and wordlist completed; mask-only (or an earlier fault) reports
# needs-investigation with a reason naming what to look at. Default to
# needs-investigation if the verdict vars were never set (e.g. mask phase bailed).
write_run_status true "$${RUN_OUTCOME:-needs-investigation}" "$${RUN_REASON:-run ended before verdict was set - see cloud-init log}" || true

log_perf "Node Complete" "DONE"
sleep 30

# Self-terminate (the shutdown -h watchdog above is the backstop)
poweroff
