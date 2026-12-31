# Same as start.sh, with the web UI next to the bot.
source mltbenv/bin/activate

# update.py makes the folder identical to UPSTREAM_REPO. If that repository
# doesn't have the web UI, this copy brings it back.
export WEBUI_BACKUP=/tmp/webui-backup
rm -rf webui/data "$WEBUI_BACKUP"
cp -a webui "$WEBUI_BACKUP"

python3 update.py
if [ ! -f webui/__main__.py ]; then
    rm -rf webui
    cp -a "$WEBUI_BACKUP" webui
fi

python3 -m webui
