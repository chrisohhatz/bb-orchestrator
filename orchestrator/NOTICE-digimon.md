# Digimon notice

Digimon and Digimon character names and artwork are trademarks and property of Bandai and Toei Animation.
This plugin is not affiliated with, endorsed by or sponsored by Bandai or Toei Animation.

Digimon presentation is enabled only when the plugin's `pokemon` setting is on and `monTheme` is `digimon`.
The default theme is `pokemon`; the master setting is off by default. Turning it off uses neutral avatars and
omits mon names and images. Switching themes preserves stored assignments and XP.

No Digimon artwork is bundled. Colour V-pet dot sprites load at runtime from
[Humulos's Digitama Hatchery](https://humulos.com/digimon/). The text-only sprite table maps display names to
colour devices and slugs. Frame 1 is `https://humulos.com/digimon/images/dot/<device>/<slug>.gif` and frame 2 is
`https://humulos.com/digimon/images/dot/<device>/frame2/<slug>.gif`. Each GIF contains a single frame;
CSS alternates the two frames every half second. Sprites retain their transparent backgrounds and pixel edges,
without a tile or crop. Reduced motion shows only frame 1 and disables the idle bob. Digimon have no shiny variants.
Digimon without a table entry have no Humulos sprite and show the neutral avatar.
