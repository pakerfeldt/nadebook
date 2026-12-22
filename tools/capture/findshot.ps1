param([datetime]$Since)
$roots = @("C:\Program Files (x86)\Steam\steamapps\common\Counter-Strike Global Offensive\game", "C:\Program Files (x86)\Steam\userdata")
foreach ($r in $roots) { Get-ChildItem $r -Recurse -File -Include *.jpg,*.png,*.tga -ErrorAction SilentlyContinue | Where-Object LastWriteTime -gt $Since | ForEach-Object { "{0}|{1}" -f $_.FullName, $_.Length } }
