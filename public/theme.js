// Crosstalk themes and appearance preferences, shared by the chat and the admin panel.
// Loaded in <head> so the page paints in the right colours straight away.
(function () {
  const THEMES = {
    midnight: { label: 'Midnight sky', dark: true, sky: true, bg: '#060a17', panel: '#0a1124', panel2: '#0f1930', raised: '#14213d', line: '#1a2848', text: '#e7edfb', dim: '#8391b3', accent: '#5b8cff', accent2: '#9b7bff', ok: '#4ade80', warn: '#fbbf24', bad: '#f87171', glow1: '#1d3a8a', glow2: '#3a1f7a' },
    // Video theme: a looping Kyoto night scene (public/bg) with lantern gold and sakura pink, petals drifting over it.
    kyoto: { label: 'Kyoto after dark', dark: true, sky: true, particles: 'petals', video: '/bg/kyoto-after-dark.mp4', poster: '/bg/kyoto-after-dark.jpg', thumb: '/bg/kyoto-after-dark-thumb.jpg', bg: '#0b0d2a', panel: '#0e1136', panel2: '#151a48', raised: '#1c2258', line: '#2b3070', text: '#f1edf9', dim: '#a6a2cc', accent: '#f4a3c4', accent2: '#f6b862', ok: '#7ee0a8', warn: '#f6b862', bad: '#ff6f86', glow1: '#3b2d86', glow2: '#7a2d5c' },
    // More video themes (public/bg): surfaces from each scene's shadows, accents from its lights.
    aurora: { label: 'Aurora listening room', dark: true, sky: true, video: '/bg/aurora-listening-room.mp4', poster: '/bg/aurora-listening-room.jpg', thumb: '/bg/aurora-listening-room-thumb.jpg', bg: '#080c20', panel: '#0c1128', panel2: '#121a36', raised: '#182244', line: '#243056', text: '#eaf0fb', dim: '#93a0c4', accent: '#43e3a4', accent2: '#f2b25e', ok: '#7ee0a8', warn: '#f2b25e', bad: '#ff6f7d', glow1: '#11506a', glow2: '#2a2a7a' },
    frequency: { label: 'Blue frequency', dark: true, sky: true, particles: 'fireflies', video: '/bg/blue-frequency.mp4', poster: '/bg/blue-frequency.jpg', thumb: '/bg/blue-frequency-thumb.jpg', bg: '#02050f', panel: '#050a1a', panel2: '#0a1228', raised: '#0f1a36', line: '#172848', text: '#e6f1ff', dim: '#7f97c0', accent: '#38b6ff', accent2: '#5ef2ff', ok: '#4ade80', warn: '#fbbf24', bad: '#ff6b8a', glow1: '#0a3a8a', glow2: '#0b4f7a' },
    istanbul: { label: 'Istanbul moon ferry', dark: true, sky: true, shade: 10, video: '/bg/istanbul-moon-ferry.mp4', poster: '/bg/istanbul-moon-ferry.jpg', thumb: '/bg/istanbul-moon-ferry-thumb.jpg', bg: '#0b0c24', panel: '#10112e', panel2: '#171a3e', raised: '#1f224c', line: '#2d2f60', text: '#f3eefa', dim: '#a7a3c8', accent: '#f5b25c', accent2: '#ee93b4', ok: '#7ee0a8', warn: '#f5b25c', bad: '#ff6f86', glow1: '#2e2a78', glow2: '#6a2e5c' },
    moonlit: { label: 'Moonlit blossoms', dark: true, sky: true, particles: 'fireflies', video: '/bg/moonlit-blossoms.mp4', poster: '/bg/moonlit-blossoms.jpg', thumb: '/bg/moonlit-blossoms-thumb.jpg', bg: '#03060c', panel: '#060b15', panel2: '#0b1220', raised: '#111a2c', line: '#1c2740', text: '#f2ecf8', dim: '#9a94b8', accent: '#f6a6d8', accent2: '#6fd3e8', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#123a5a', glow2: '#5a1f5a' },
    nyc: { label: 'Manhattan blue hour', dark: true, sky: true, shade: 8, video: '/bg/new-york.mp4', poster: '/bg/new-york.jpg', thumb: '/bg/new-york-thumb.jpg', bg: '#030a24', panel: '#06102e', panel2: '#0b183c', raised: '#11214c', line: '#1a2e62', text: '#eaf0ff', dim: '#8f9fd0', accent: '#ffc35a', accent2: '#38c8ff', ok: '#4ade80', warn: '#ffc35a', bad: '#ff6b6b', glow1: '#0f2f8a', glow2: '#6a4a14' },
    paris: { label: 'Paris by the Seine', dark: true, sky: true, video: '/bg/paris.mp4', poster: '/bg/paris.jpg', thumb: '/bg/paris-thumb.jpg', bg: '#040a26', panel: '#071030', panel2: '#0c183e', raised: '#12214e', line: '#1c2d64', text: '#eef1ff', dim: '#93a0cf', accent: '#f4a640', accent2: '#9db4ff', ok: '#4ade80', warn: '#f4c040', bad: '#ff6b6b', glow1: '#13308a', glow2: '#7a4a14' },
    pixel: { label: 'Pixel rail', dark: true, sky: false, particles: 'pixels', shade: 35, video: '/bg/pixel-rail.mp4', poster: '/bg/pixel-rail.jpg', thumb: '/bg/pixel-rail-thumb.jpg', bg: '#161a24', panel: '#1e2430', panel2: '#262d3b', raised: '#2f3748', line: '#424b60', text: '#f3f5fa', dim: '#c2c8d6', accent: '#f59a86', accent2: '#f7b3c6', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f7d', glow1: '#4a5470', glow2: '#7a4a5a' },
    rio: { label: 'Copacabana nights', dark: true, sky: true, video: '/bg/rio.mp4', poster: '/bg/rio.jpg', thumb: '/bg/rio-thumb.jpg', bg: '#030820', panel: '#06102a', panel2: '#0b1838', raised: '#112046', line: '#1b2c5c', text: '#eef1fb', dim: '#909dc8', accent: '#ff9f43', accent2: '#6cc4ff', ok: '#4ade80', warn: '#ffc35a', bad: '#ff6b6b', glow1: '#0e2a7a', glow2: '#7a4414' },
    sakura: { label: 'Sakura lantern garden', dark: true, sky: true, particles: 'petals', shade: 18, video: '/bg/sakura-garden.mp4', poster: '/bg/sakura-garden.jpg', thumb: '/bg/sakura-garden-thumb.jpg', bg: '#0d0b2c', panel: '#130f36', panel2: '#1b1646', raised: '#241e56', line: '#33296c', text: '#f5eefb', dim: '#c4b8e2', accent: '#ee9ae6', accent2: '#ffc069', ok: '#7ee0a8', warn: '#ffc069', bad: '#ff6f86', glow1: '#3d2a8a', glow2: '#8a2d6e' },
    seoul: { label: 'Seoul after hours', dark: true, sky: true, particles: 'pixels', video: '/bg/seoul-after-hours.mp4', poster: '/bg/seoul-after-hours.jpg', thumb: '/bg/seoul-after-hours-thumb.jpg', bg: '#0e0a1e', panel: '#140e28', panel2: '#1c1436', raised: '#251b44', line: '#352758', text: '#f4edfa', dim: '#ab9fc8', accent: '#ffb65c', accent2: '#4fe0d2', ok: '#7ee0a8', warn: '#ffb65c', bad: '#ff6f86', glow1: '#4a1f7a', glow2: '#1f5a5c' },
    tokyo: { label: 'Tokyo night rain', dark: true, sky: true, particles: 'rain', video: '/bg/tokyo.mp4', poster: '/bg/tokyo.jpg', thumb: '/bg/tokyo-thumb.jpg', bg: '#020820', panel: '#04102a', panel2: '#081838', raised: '#0d2146', line: '#152d5a', text: '#e8f0ff', dim: '#8aa0cc', accent: '#ff9a4a', accent2: '#3fa9ff', ok: '#4ade80', warn: '#fbbf24', bad: '#ff5f6d', glow1: '#0a2f7a', glow2: '#7a3010' },
    violet: { label: 'Violet desk', dark: true, sky: false, shade: 25, video: '/bg/violet-desk.mp4', poster: '/bg/violet-desk.jpg', thumb: '/bg/violet-desk-thumb.jpg', bg: '#120c26', panel: '#181030', panel2: '#20173e', raised: '#2a1f4e', line: '#3a2c66', text: '#f3edff', dim: '#c6bae8', accent: '#c4a4ff', accent2: '#4fd0ff', ok: '#7ee0a8', warn: '#fbbf24', bad: '#ff6f86', glow1: '#4a2a9a', glow2: '#1f4a8a' },
    // Original background loops and the Quiet Night set (public/bg): loop joins crossfaded, the doubled last frame and frozen tails cut,
    // the portrait Sunlit window set on a blurred landscape fill. Palettes come from each scene; shade dims the bright day scenes.
    hilltop: { label: 'Hilltop observatory', dark: true, sky: false, shade: 7, video: '/bg/hilltop-observatory.mp4?v=3', poster: '/bg/hilltop-observatory.jpg?v=3', thumb: '/bg/hilltop-observatory-thumb.jpg?v=3', bg: '#060d16', panel: '#0a1422', panel2: '#0e1c2f', raised: '#12253d', line: '#1c3454', text: '#eef2f7', dim: '#a2b0c3', accent: '#71a2f4', accent2: '#f0a375', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d4272', glow2: '#1e3967' },
    laundromat: { label: 'Blue-hour laundromat', dark: true, sky: false, shade: 4, video: '/bg/blue-hour-laundromat.mp4?v=2', poster: '/bg/blue-hour-laundromat.jpg?v=2', thumb: '/bg/blue-hour-laundromat-thumb.jpg?v=2', bg: '#060d16', panel: '#0a1322', panel2: '#0e1b2f', raised: '#12233d', line: '#1c3354', text: '#eef1f7', dim: '#a2afc3', accent: '#71c3f4', accent2: '#f0c275', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d3f72', glow2: '#1e4b67' },
    erhu: { label: 'Snowy erhu pavilion', dark: true, sky: false, shade: 28, video: '/bg/snowy-erhu-pavilion.mp4?v=3', poster: '/bg/snowy-erhu-pavilion.jpg?v=3', thumb: '/bg/snowy-erhu-pavilion-thumb.jpg?v=3', bg: '#0a0d12', panel: '#0f141d', panel2: '#151c28', raised: '#1b2434', line: '#283448', text: '#eef1f7', dim: '#a2aec3', accent: '#71a2f4', accent2: '#a375f0', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d3b72', glow2: '#1e3967' },
    balcony: { label: 'Twilight balcony', dark: true, sky: true, shade: 7, video: '/bg/twilight-balcony.mp4?v=2', poster: '/bg/twilight-balcony.jpg?v=2', thumb: '/bg/twilight-balcony-thumb.jpg?v=2', bg: '#070616', panel: '#0a0a22', panel2: '#0f0e2f', raised: '#13123d', line: '#1e1c54', text: '#eeeef7', dim: '#a2a2c3', accent: '#f471e3', accent2: '#f07585', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1f1d72', glow2: '#671e5e' },
    lavender: { label: 'Lavender at dusk', dark: true, sky: true, particles: 'fireflies', shade: 5, video: '/bg/lavender-dusk.mp4?v=2', poster: '/bg/lavender-dusk.jpg?v=2', thumb: '/bg/lavender-dusk-thumb.jpg?v=2', bg: '#090616', panel: '#0e0a22', panel2: '#130e2f', raised: '#19123d', line: '#261c54', text: '#efeef7', dim: '#a7a2c3', accent: '#c371f4', accent2: '#f075c2', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#2b1d72', glow2: '#4b1e67' },
    starlight: { label: 'Golden starlight', dark: true, sky: true, video: '/bg/golden-starlight.mp4?v=2', poster: '/bg/golden-starlight.jpg?v=2', thumb: '/bg/golden-starlight-thumb.jpg?v=2', bg: '#110913', panel: '#1a0e1d', panel2: '#251429', raised: '#301a35', line: '#432749', text: '#f5eef7', dim: '#bda2c3', accent: '#f4c371', accent2: '#7585f0', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#621d72', glow2: '#674b1e' },
    icy: { label: 'Icy ribbons', dark: true, sky: false, shade: 30, video: '/bg/icy-ribbons.mp4?v=3', poster: '/bg/icy-ribbons.jpg?v=3', thumb: '/bg/icy-ribbons-thumb.jpg?v=3', bg: '#0a0d12', panel: '#10151b', panel2: '#171d26', raised: '#1e2632', line: '#2b3645', text: '#eef2f7', dim: '#a2b0c3', accent: '#71c3f4', accent2: '#8575f0', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d4172', glow2: '#1e4b67' },
    blossoms: { label: 'Cherry blossoms', dark: true, sky: false, particles: 'petals', shade: 37, video: '/bg/cherry-blossoms.mp4?v=2', poster: '/bg/cherry-blossoms.jpg?v=2', thumb: '/bg/cherry-blossoms-thumb.jpg?v=2', bg: '#120a11', panel: '#1c0f1a', panel2: '#281525', raised: '#331c2f', line: '#472942', text: '#f7eef5', dim: '#c3a2bd', accent: '#f471e3', accent2: '#f07585', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#721d63', glow2: '#671e5e' },
    butterflies: { label: 'Blue butterflies', dark: true, sky: false, shade: 19, video: '/bg/blue-butterflies.mp4?v=2', poster: '/bg/blue-butterflies.jpg?v=2', thumb: '/bg/blue-butterflies-thumb.jpg?v=2', bg: '#060b16', panel: '#0a1122', panel2: '#0e182f', raised: '#12203d', line: '#1c2e54', text: '#eef1f7', dim: '#a2acc3', accent: '#71a2f4', accent2: '#75f0e0', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d3872', glow2: '#1e3967' },
    seaside: { label: 'Seaside breeze', dark: true, sky: false, shade: 22, video: '/bg/seaside-breeze.mp4?v=2', poster: '/bg/seaside-breeze.jpg?v=2', thumb: '/bg/seaside-breeze-thumb.jpg?v=2', bg: '#060d16', panel: '#0a1422', panel2: '#0e1d2f', raised: '#12253d', line: '#1c3554', text: '#eef2f7', dim: '#a2b1c3', accent: '#71c3f4', accent2: '#f08575', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d4272', glow2: '#1e4b67' },
    sunset: { label: 'Rooftop sunset', dark: true, sky: false, shade: 18, video: '/bg/rooftop-sunset.mp4?v=2', poster: '/bg/rooftop-sunset.jpg?v=2', thumb: '/bg/rooftop-sunset-thumb.jpg?v=2', bg: '#0a0814', panel: '#0f0c1f', panel2: '#15112c', raised: '#1b1639', line: '#28224e', text: '#efeef7', dim: '#a7a2c3', accent: '#71a2f4', accent2: '#f07585', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#291d72', glow2: '#1e3967' },
    sunlit: { label: 'Sunlit window', dark: true, sky: false, shade: 26, video: '/bg/sunlit-window.mp4?v=2', poster: '/bg/sunlit-window.jpg?v=2', thumb: '/bg/sunlit-window-thumb.jpg?v=2', bg: '#0a1112', panel: '#101a1b', panel2: '#172526', raised: '#1d2f32', line: '#2b4245', text: '#eef6f7', dim: '#a2c0c3', accent: '#71e3f4', accent2: '#e0f075', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d6972', glow2: '#1e5e67' },
    bluerooftop: { label: 'Blue rooftop', dark: true, sky: false, shade: 16, video: '/bg/blue-rooftop.mp4?v=3', poster: '/bg/blue-rooftop.jpg?v=3', thumb: '/bg/blue-rooftop-thumb.jpg?v=3', bg: '#060d16', panel: '#0a1522', panel2: '#0e1d2f', raised: '#12263d', line: '#1c3654', text: '#eef2f7', dim: '#a2b1c3', accent: '#71c3f4', accent2: '#75f0c2', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d4472', glow2: '#1e4b67' },
    afterdark: { label: 'Observatory after dark', dark: true, sky: true, video: '/bg/observatory-after-dark.mp4?v=3', poster: '/bg/observatory-after-dark.jpg?v=3', thumb: '/bg/observatory-after-dark-thumb.jpg?v=3', bg: '#060c16', panel: '#0a1322', panel2: '#0e1b2f', raised: '#12233d', line: '#1c3254', text: '#eef1f7', dim: '#a2afc3', accent: '#f4c171', accent2: '#75e0f0', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d3e72', glow2: '#674a1e' },
    galaxybloom: { label: 'Galaxy bloom', dark: true, sky: true, video: '/bg/observatory-galaxy-bloom.mp4', poster: '/bg/observatory-galaxy-bloom.jpg', thumb: '/bg/observatory-galaxy-bloom-thumb.jpg', bg: '#060c16', panel: '#0a1322', panel2: '#0e1b2f', raised: '#12233d', line: '#1c3254', text: '#eef1f7', dim: '#a2afc3', accent: '#71a2f4', accent2: '#f08575', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d3e72', glow2: '#1e3967' },
    library: { label: 'Cliffside library', dark: true, sky: true, particles: 'rain', video: '/bg/cliffside-library.mp4', poster: '/bg/cliffside-library.jpg', thumb: '/bg/cliffside-library-thumb.jpg', bg: '#071015', panel: '#0b1920', panel2: '#10232e', raised: '#142d3b', line: '#1f3f51', text: '#eef4f7', dim: '#a2b7c3', accent: '#71a2f4', accent2: '#f0a375', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d5472', glow2: '#1e3967' },
    moonbridge: { label: 'Moonbridge shrine', dark: true, sky: true, shade: 5, video: '/bg/moonbridge-shrine.mp4', poster: '/bg/moonbridge-shrine.jpg', thumb: '/bg/moonbridge-shrine-thumb.jpg', bg: '#0a0c12', panel: '#0f121c', panel2: '#151a28', raised: '#1b2134', line: '#283048', text: '#eef0f7', dim: '#a2aac3', accent: '#71a2f4', accent2: '#f0c275', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d3272', glow2: '#1e3967' },
    hilltopnight: { label: 'Observatory at night', dark: true, sky: true, video: '/bg/hilltop-observatory-night.mp4', poster: '/bg/hilltop-observatory-night.jpg', thumb: '/bg/hilltop-observatory-night-thumb.jpg', bg: '#060b16', panel: '#0a1122', panel2: '#0e182f', raised: '#121f3d', line: '#1c2d54', text: '#eef1f7', dim: '#a2acc3', accent: '#f4cb71', accent2: '#75d6f0', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d3772', glow2: '#67501e' },
    midnightlaundromat: { label: 'Midnight laundromat', dark: true, sky: true, video: '/bg/midnight-laundromat.mp4', poster: '/bg/midnight-laundromat.jpg', thumb: '/bg/midnight-laundromat-thumb.jpg', bg: '#060b16', panel: '#0a1122', panel2: '#0e182f', raised: '#121f3d', line: '#1c2d54', text: '#eef0f7', dim: '#a2acc3', accent: '#f4c371', accent2: '#75def0', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d3772', glow2: '#674b1e' },
    snowpavilion: { label: 'Snow pavilion', dark: true, sky: true, video: '/bg/snow-pavilion.mp4', poster: '/bg/snow-pavilion.jpg', thumb: '/bg/snow-pavilion-thumb.jpg', bg: '#060c16', panel: '#0a1322', panel2: '#0e1b2f', raised: '#12223d', line: '#1c3154', text: '#eef1f7', dim: '#a2aec3', accent: '#71a2f4', accent2: '#f08775', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d3d72', glow2: '#1e3967' },
    stargazer: { label: 'Stargazer meadow', dark: true, sky: true, video: '/bg/stargazer-meadow.mp4', poster: '/bg/stargazer-meadow.jpg', thumb: '/bg/stargazer-meadow-thumb.jpg', bg: '#0a0e12', panel: '#10151c', panel2: '#161e27', raised: '#1d2632', line: '#2a3646', text: '#eef2f7', dim: '#a2b0c3', accent: '#f4bb71', accent2: '#75e6f0', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d4272', glow2: '#67471e' },
    lasttrain: { label: 'Last train by the bay', dark: true, sky: true, video: '/bg/last-train-bay.mp4', poster: '/bg/last-train-bay.jpg', thumb: '/bg/last-train-bay-thumb.jpg', bg: '#0a0f12', panel: '#10171c', panel2: '#162127', raised: '#1c2a33', line: '#2a3b46', text: '#eef3f7', dim: '#a2b6c3', accent: '#f4a471', accent2: '#75f0e4', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d5172', glow2: '#673a1e' },
    greenhouse: { label: 'Midnight greenhouse', dark: true, sky: true, particles: 'fireflies', video: '/bg/midnight-greenhouse.mp4', poster: '/bg/midnight-greenhouse.jpg', thumb: '/bg/midnight-greenhouse-thumb.jpg', bg: '#080e14', panel: '#0d161f', panel2: '#121f2b', raised: '#172838', line: '#23394d', text: '#eef2f7', dim: '#a2b3c3', accent: '#f4af71', accent2: '#75f0ef', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d4a72', glow2: '#67401e' },
    winterchime: { label: 'Winter chime', dark: true, sky: true, video: '/bg/winter-chime.mp4', poster: '/bg/winter-chime.jpg', thumb: '/bg/winter-chime-thumb.jpg', bg: '#0a0c12', panel: '#10131b', panel2: '#161b27', raised: '#1d2232', line: '#2b3246', text: '#eef0f7', dim: '#a2aac3', accent: '#f4d171', accent2: '#75d0f0', ok: '#7ee0a8', warn: '#f6c56a', bad: '#ff6f86', glow1: '#1d3372', glow2: '#67541e' },
    deepsea: { label: 'Deep sea', dark: true, sky: true, bg: '#041016', panel: '#071a22', panel2: '#0b232d', raised: '#102e3a', line: '#14394a', text: '#e2f3f8', dim: '#7fa3b0', accent: '#2dd4bf', accent2: '#38bdf8', ok: '#4ade80', warn: '#fbbf24', bad: '#fb7185', glow1: '#0e4a5c', glow2: '#0b3b63' },
    nebula: { label: 'Nebula', dark: true, sky: true, bg: '#0b0716', panel: '#120c22', panel2: '#191130', raised: '#22183e', line: '#2a1f4a', text: '#efe9fb', dim: '#9a8fb8', accent: '#b07cff', accent2: '#ff7cc8', ok: '#4ade80', warn: '#fbbf24', bad: '#f87171', glow1: '#4a1f7a', glow2: '#7a1f5c' },
    forest: { label: 'Pine', dark: true, sky: false, bg: '#0b1210', panel: '#101917', panel2: '#14201d', raised: '#1a2925', line: '#21332e', text: '#e5efe9', dim: '#8ba39a', accent: '#3fb27f', accent2: '#8fd16a', ok: '#4ade80', warn: '#e8b339', bad: '#f87171', glow1: '#174a36', glow2: '#2b3f17' },
    ember: { label: 'Ember', dark: true, sky: false, bg: '#120c0a', panel: '#1a1210', panel2: '#221815', raised: '#2b1f1b', line: '#3a2a24', text: '#f6ebe6', dim: '#b39a8f', accent: '#ff8a4c', accent2: '#ffc14c', ok: '#4ade80', warn: '#fbbf24', bad: '#ff6b6b', glow1: '#5c2a14', glow2: '#5c4214' },
    graphite: { label: 'Graphite', dark: true, sky: false, bg: '#0f1012', panel: '#16171a', panel2: '#1c1e22', raised: '#24262b', line: '#2c2f35', text: '#ececee', dim: '#9497a0', accent: '#a5b4fc', accent2: '#c4b5fd', ok: '#4ade80', warn: '#fbbf24', bad: '#f87171', glow1: '#2a2d36', glow2: '#2a2d36' },
    rose: { label: 'Rosewood', dark: true, sky: false, bg: '#140a0e', panel: '#1c0f15', panel2: '#25141c', raised: '#2f1a24', line: '#3d2230', text: '#f8e9ef', dim: '#b8919f', accent: '#ff6fa3', accent2: '#ffa36f', ok: '#4ade80', warn: '#fbbf24', bad: '#ff6b6b', glow1: '#5c1a36', glow2: '#5c2f1a' },
    daylight: { label: 'Daylight', dark: false, sky: false, bg: '#f3f6fb', panel: '#ffffff', panel2: '#eef2f8', raised: '#ffffff', line: '#dbe2ee', text: '#141a26', dim: '#5d6880', accent: '#3b6cf6', accent2: '#7c5cf6', ok: '#16a34a', warn: '#c27c0e', bad: '#dc2626', glow1: '#c9d8ff', glow2: '#e3d6ff' },
    paper: { label: 'Paper', dark: false, sky: false, bg: '#f6f1e7', panel: '#fbf8f1', panel2: '#efe8da', raised: '#fffdf8', line: '#e0d6c3', text: '#2a2418', dim: '#7a6e58', accent: '#b8572a', accent2: '#2a7ab8', ok: '#3f8f3f', warn: '#a8741a', bad: '#c0392b', glow1: '#ead9bf', glow2: '#d9e3ea' },
    contrast: { label: 'High contrast', dark: true, sky: false, bg: '#000000', panel: '#050505', panel2: '#101010', raised: '#161616', line: '#5a5a5a', text: '#ffffff', dim: '#c8c8c8', accent: '#ffd400', accent2: '#00e5ff', ok: '#00ff7f', warn: '#ffd400', bad: '#ff4d4d', glow1: '#000', glow2: '#000' },
  };
  const DEFAULTS = {
    theme: 'midnight', accent: '', sky: true, anim: true, density: 'cozy', fontSize: 14, radius: 'round', motion: 'full',
    enterSends: true, time24: false, seconds: false, group: true, notify: 'mentions', sound: true, hubName: 'Crosstalk', panel: true,
    bgMode: 'theme', bgCustom: '', bgCustomKind: '', bgCustomName: '', bgDim: 30,
  };
  const KEY = 'ctPrefs';
  function load() {
    try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch { return Object.assign({}, DEFAULTS); }
  }
  let prefs = load();
  // ?theme=kyoto in a link switches (and remembers) the theme.
  try { const q = new URLSearchParams(location.search).get('theme'); if (q && THEMES[q] && q !== prefs.theme) { prefs.theme = q; prefs.accent = ''; localStorage.setItem(KEY, JSON.stringify(prefs)); } } catch { /* no storage */ }
  const listeners = new Set();

  function hexToRgb(h) {
    const m = String(h).replace('#', '').match(/^([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [128, 128, 128];
  }
  function ink(hex) {
    const [r, g, b] = hexToRgb(hex).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4 ? '#0a0d16' : '#ffffff';
  }

  // A fixed, random starfield as an SVG data URL (generated once per page).
  let starsUrl = '';
  function stars() {
    if (starsUrl) return starsUrl;
    let dots = '';
    for (let i = 0; i < 140; i++) {
      const x = (Math.random() * 1600).toFixed(0), y = (Math.random() * 1000).toFixed(0);
      const r = (Math.random() < 0.85 ? 0.5 + Math.random() * 0.6 : 1.1 + Math.random() * 0.7).toFixed(2);
      dots += `<circle cx='${x}' cy='${y}' r='${r}' fill='white' fill-opacity='${(0.25 + Math.random() * 0.6).toFixed(2)}'/>`;
    }
    starsUrl = `url("data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='1600' height='1000'>${dots}</svg>`)}")`;
    return starsUrl;
  }

  function apply() {
    const t = THEMES[prefs.theme] || THEMES.midnight;
    const accent = prefs.accent || t.accent;
    const root = document.documentElement;
    const set = (k, v) => root.style.setProperty(k, v);
    for (const k of ['bg', 'panel', 'panel2', 'raised', 'line', 'text', 'dim', 'accent2', 'ok', 'warn', 'bad', 'glow1', 'glow2']) set('--' + k, t[k]);
    set('--accent', accent);
    set('--accent-ink', ink(accent));
    set('--accent-rgb', hexToRgb(accent).join(','));
    set('--fs', prefs.fontSize + 'px');
    set('--r', prefs.radius === 'sharp' ? '4px' : prefs.radius === 'soft' ? '8px' : '12px');
    // Static stars only when the animated canvas is switched off.
    set('--stars', t.sky && prefs.sky && prefs.anim === false ? stars() : 'none');
    root.dataset.theme = prefs.theme;
    root.dataset.mode = t.dark ? 'dark' : 'light';
    root.dataset.density = prefs.density;
    root.dataset.motion = prefs.motion;
    root.dataset.sky = String(Boolean(t.sky && prefs.sky));
    root.style.colorScheme = t.dark ? 'dark' : 'light';
    let meta = document.querySelector('meta[name=theme-color]');
    if (!meta) { meta = document.createElement('meta'); meta.name = 'theme-color'; document.head.appendChild(meta); }
    meta.content = t.panel;
    applyMedia();
    listeners.forEach((fn) => { try { fn(prefs); } catch { /* listener error */ } });
  }

  function setPrefs(patch) {
    prefs = Object.assign({}, prefs, patch);
    localStorage.setItem(KEY, JSON.stringify(prefs));
    apply();
  }
  // Keep the chat and admin windows in step.
  window.addEventListener('storage', (e) => { if (e.key === KEY) { prefs = load(); apply(); } });

  // ---------- background video / image ----------
  // Video themes (and a file you upload in Settings → Appearance) play muted and looping behind the
  // UI, with the poster shown at once and a dimming shade on top so text stays readable.
  const media = { key: '', wrap: null, el: null, shade: null };
  function mediaSource() {
    const t = THEMES[prefs.theme] || THEMES.midnight;
    if (prefs.bgMode === 'off') return null;
    if (prefs.bgMode === 'custom' && prefs.bgCustom) {
      let tok = '';
      try { tok = localStorage.getItem('ctToken') || ''; } catch { /* no storage */ }
      const url = prefs.bgCustom + (tok && prefs.bgCustom.indexOf('/bg/custom/') === 0 ? '?token=' + encodeURIComponent(tok) : '');
      return { kind: prefs.bgCustomKind === 'image' ? 'image' : 'video', url, poster: '' };
    }
    if (t.video) return { kind: 'video', url: t.video, poster: t.poster || '' };
    if (t.image) return { kind: 'image', url: t.image, poster: t.image };
    return null;
  }
  function mediaPlay() {
    const v = media.el;
    if (!v || v.tagName !== 'VIDEO') return;
    if (prefs.anim !== false && prefs.motion !== 'reduced' && !document.hidden) { const p = v.play(); if (p && p.catch) p.catch(() => {}); } else v.pause();
  }
  function applyMedia() {
    if (!document.body) return;
    const t = THEMES[prefs.theme] || THEMES.midnight;
    const m = mediaSource();
    const key = m ? m.kind + '|' + m.url : '';
    if (key !== media.key) {
      media.key = key;
      if (media.wrap) media.wrap.remove();
      media.wrap = media.el = media.shade = null;
      if (m) {
        const wrap = document.createElement('div');
        wrap.id = 'bgLayer';
        wrap.setAttribute('aria-hidden', 'true');
        wrap.style.cssText = 'position:fixed;inset:0;z-index:-1;pointer-events:none;overflow:hidden;background:var(--bg) center/cover no-repeat' + (m.poster ? ';background-image:url("' + m.poster + '")' : '');
        const el = document.createElement(m.kind === 'video' ? 'video' : 'img');
        el.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity .9s ease';
        el.addEventListener(m.kind === 'video' ? 'loadeddata' : 'load', () => { el.style.opacity = '1'; }, { once: true });
        el.addEventListener('error', () => { if (media.el === el) { el.remove(); media.el = null; if (!m.poster) { wrap.remove(); document.documentElement.dataset.bg = 'plain'; } } });
        if (m.kind === 'video') {
          el.muted = true; el.defaultMuted = true; el.loop = true; el.playsInline = true; el.preload = 'auto';
          el.setAttribute('muted', ''); el.setAttribute('playsinline', ''); el.setAttribute('disablepictureinpicture', '');
        } else el.alt = '';
        el.src = m.url;
        const shade = document.createElement('div');
        wrap.append(el, shade);
        document.body.prepend(wrap);
        media.wrap = wrap; media.el = el; media.shade = shade;
      }
    }
    document.documentElement.dataset.bg = media.wrap ? 'media' : 'plain';
    if (media.shade) {
      // A theme over a bright video (shade: extra dimming, in %) gets a darker, flatter shade so light text stays readable.
      const boost = prefs.bgMode === 'custom' ? 0 : Number(t.shade) || 0;
      const d = Math.max(0, Math.min(85, (Number(prefs.bgDim) || 0) + boost)) / 100, c = hexToRgb(t.bg).join(',');
      media.shade.style.cssText = 'position:absolute;inset:0;background:linear-gradient(180deg,rgba(' + c + ',' + (d * (boost ? 0.85 : 0.55)).toFixed(3) + ') 0%,rgba(' + c + ',' + d.toFixed(3) + ') 55%,rgba(' + c + ',' + Math.min(1, d + 0.2).toFixed(3) + ') 100%)';
    }
    mediaPlay();
  }
  document.addEventListener('visibilitychange', mediaPlay);

  // ---------- animated background ----------
  // One fixed canvas behind everything: drifting, twinkling stars with mouse parallax and the odd
  // shooting star on night themes; slow floating motes in the accent colour on the others. Video themes
  // can pick their own mode instead: petals, pixels (pixel-art petals), rain or fireflies.
  // Capped at 30 fps, paused while the window is hidden, a still frame when motion is reduced.
  const sky = { canvas: null, ctx: null, parts: [], shooters: [], w: 0, h: 0, dpr: 1, mx: 0, my: 0, px: 0, py: 0, last: 0, nextShoot: 0, raf: 0 };
  function skyMode() {
    const t = THEMES[prefs.theme] || THEMES.midnight;
    if (prefs.anim === false) return 'off';
    if (t.particles && prefs.bgMode !== 'custom') return prefs.sky ? t.particles : 'off';
    if (media.wrap) return 'off'; // your own video/image: leave it clean
    return t.sky && prefs.sky ? 'stars' : 'motes';
  }
  function seed() {
    const n = Math.min(260, Math.round((sky.w * sky.h) / 8000));
    sky.parts = [];
    for (let i = 0; i < n; i++) {
      const z = 0.15 + Math.random() * 0.85;
      sky.parts.push({ x: Math.random() * sky.w, y: Math.random() * sky.h, z, r: (Math.random() < 0.9 ? 0.5 + Math.random() * 0.9 : 1.4 + Math.random() * 0.9) * z + 0.3,
        ph: Math.random() * 6.28, sp: 0.6 + Math.random() * 1.8, vy: -(4 + Math.random() * 10) * z, hue: Math.random(),
        // petals: size, drift, fall speed, spin and colour (mostly sakura, the odd maple leaf red)
        pr: 2.6 + 4.6 * z, pvx: -(8 + Math.random() * 24), pvy: 14 + 30 * z, rot: Math.random() * 6.28, vr: (Math.random() - 0.5) * 2.2,
        col: Math.random() < 0.12 ? '#c8323f' : Math.random() < 0.5 ? '#f7b6d0' : '#fcd6e4' });
    }
  }
  function resize() {
    if (!sky.canvas) return;
    sky.dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    sky.w = innerWidth; sky.h = innerHeight;
    sky.canvas.width = Math.round(sky.w * sky.dpr); sky.canvas.height = Math.round(sky.h * sky.dpr);
    sky.ctx.setTransform(sky.dpr, 0, 0, sky.dpr, 0, 0);
    seed();
    draw(performance.now(), true);
  }
  function draw(now, force) {
    const mode = skyMode();
    const c = sky.ctx;
    if (!c) return;
    const still = prefs.motion === 'reduced';
    if (!force && !still && now - sky.last < 33) { sky.raf = requestAnimationFrame(draw); return; }
    const dt = Math.min(0.1, (now - (sky.last || now)) / 1000);
    sky.last = now;
    c.clearRect(0, 0, sky.w, sky.h);
    if (mode !== 'off') {
      const t = THEMES[prefs.theme] || THEMES.midnight;
      const accent = hexToRgb(prefs.accent || t.accent), accent2 = hexToRgb(t.accent2);
      sky.px += (sky.mx - sky.px) * 0.04; sky.py += (sky.my - sky.py) * 0.04;
      const s = now / 1000;
      const count = mode === 'petals' ? Math.min(sky.parts.length, Math.round(18 + sky.w / 50))
        : mode === 'pixels' ? Math.min(sky.parts.length, 60, Math.round(18 + sky.w / 50))
          : mode === 'rain' ? Math.min(sky.parts.length, 60)
            : mode === 'fireflies' ? Math.min(sky.parts.length, 48, Math.round(16 + sky.w / 60)) : sky.parts.length;
      // fireflies glow in the theme's two accents; rain is one pale stroke style for the whole frame
      const glowA = mode === 'fireflies' ? `rgb(${accent.map((v) => Math.min(255, v + 50)).join(',')})` : '';
      const glowB = mode === 'fireflies' ? `rgb(${accent2.map((v) => Math.min(255, v + 50)).join(',')})` : '';
      if (mode === 'rain') { c.strokeStyle = '#cfe0ff'; c.lineWidth = 1; c.lineCap = 'round'; }
      for (let i = 0; i < count; i++) {
        const p = sky.parts[i];
        if (mode === 'rain') {
          // thin slanted streaks, nearer drops faster, longer and brighter
          const v = 520 + 480 * p.z, len = 8 + 16 * p.z;
          p.y += v * dt; p.x -= v * 0.16 * dt;
          if (p.y > sky.h + len) { p.y = -len - Math.random() * 40; p.x = Math.random() * (sky.w + sky.h * 0.16); }
          if (p.x < -len) p.x += sky.w + len * 2;
          const x = p.x + sky.px * p.z * 10, y = p.y + sky.py * p.z * 6;
          c.globalAlpha = 0.08 + 0.22 * p.z;
          c.beginPath(); c.moveTo(x, y); c.lineTo(x + len * 0.16, y - len); c.stroke();
        } else if (mode === 'fireflies') {
          // slow wandering, rising glow dots that pulse on and off
          p.x += (Math.sin(s * 0.31 * p.sp + p.ph) * 12 + Math.sin(s * 0.9 + p.ph * 2) * 4) * dt;
          p.y += (p.vy * 0.25 + Math.cos(s * 0.27 * p.sp + p.ph * 1.7) * 10) * dt;
          if (p.y < -10) { p.y = sky.h + 10; p.x = Math.random() * sky.w; }
          if (p.x < -10) p.x += sky.w + 20; else if (p.x > sky.w + 10) p.x -= sky.w + 20;
          const x = p.x + sky.px * p.z * 18, y = p.y + sky.py * p.z * 12;
          const pulse = 0.5 + 0.5 * Math.sin(s * p.sp * 0.9 + p.ph), a = (0.25 + 0.6 * p.z) * (0.2 + 0.8 * pulse * pulse), r = 0.8 + 1.6 * p.z;
          c.fillStyle = p.hue < 0.6 ? glowA : glowB;
          c.globalAlpha = a * 0.16; c.beginPath(); c.arc(x, y, r * 4.5, 0, 6.283); c.fill();
          c.globalAlpha = a; c.beginPath(); c.arc(x, y, r, 0, 6.283); c.fill();
        } else if (mode === 'pixels') {
          // pixel-art petals: grid-snapped blocks that flip between two frames as they flutter down
          p.y += p.pvy * 0.8 * dt; p.x += (p.pvx * 0.8 + Math.sin(s * 0.7 + p.ph) * 14) * dt;
          if (p.y > sky.h + 10 || p.x < -10) { p.y = -8 - Math.random() * 60; p.x = Math.random() * (sky.w + 240); }
          const q = p.z > 0.6 ? 4 : p.z > 0.3 ? 3 : 2, flip = Math.sin(s * p.sp * 0.8 + p.ph) > 0;
          const x = Math.round((p.x + sky.px * p.z * 16) / q) * q, y = Math.round((p.y + sky.py * p.z * 10) / q) * q;
          c.globalAlpha = 0.45 + 0.5 * p.z; c.fillStyle = p.col === '#c8323f' ? '#e889b4' : p.col;
          c.fillRect(x, y, flip ? q * 2 : q, flip ? q : q * 2);
        } else if (mode === 'petals') {
          p.y += p.pvy * dt; p.x += (p.pvx + Math.sin(s * 0.7 + p.ph) * 16) * dt; p.rot += p.vr * dt;
          if (p.y > sky.h + 14 || p.x < -14) { p.y = -12 - Math.random() * 60; p.x = Math.random() * (sky.w + 240); }
          const x = p.x + sky.px * p.z * 16, y = p.y + sky.py * p.z * 10;
          c.save(); c.translate(x, y); c.rotate(p.rot); c.scale(1, 0.3 + 0.7 * Math.abs(Math.sin(s * p.sp * 0.8 + p.ph)));
          c.globalAlpha = 0.35 + 0.55 * p.z; c.fillStyle = p.col;
          c.beginPath(); c.ellipse(0, 0, p.pr, p.pr * 0.62, 0, 0, 6.283); c.fill();
          c.restore();
        } else if (mode === 'stars') {
          p.x -= 3 * p.z * dt;
          if (p.x < -4) p.x += sky.w + 8;
          const tw = 0.55 + 0.45 * Math.sin(s * p.sp + p.ph);
          const x = p.x + sky.px * p.z * 18, y = p.y + sky.py * p.z * 12;
          c.globalAlpha = (0.25 + 0.75 * p.z) * tw;
          c.fillStyle = p.hue < 0.12 ? `rgb(${accent2.join(',')})` : p.hue < 0.3 ? `rgb(${accent.map((v) => Math.min(255, v + 90)).join(',')})` : '#ffffff';
          c.beginPath(); c.arc(x, y, p.r, 0, 6.283); c.fill();
          if (p.r > 1.5) { c.globalAlpha *= 0.18; c.beginPath(); c.arc(x, y, p.r * 3.2, 0, 6.283); c.fill(); }
        } else {
          p.y += p.vy * dt * 0.6;
          p.x += Math.sin(s * 0.4 + p.ph) * 6 * dt;
          if (p.y < -6) { p.y = sky.h + 6; p.x = Math.random() * sky.w; }
          const x = p.x + sky.px * p.z * 14, y = p.y + sky.py * p.z * 10;
          c.globalAlpha = (t.dark ? 0.18 : 0.14) + 0.3 * p.z * (0.6 + 0.4 * Math.sin(s * p.sp + p.ph));
          c.fillStyle = `rgb(${(p.hue < 0.5 ? accent : accent2).join(',')})`;
          c.beginPath(); c.arc(x, y, p.r * 1.3, 0, 6.283); c.fill();
        }
      }
      if (mode === 'stars' && !still) {
        if (now > sky.nextShoot) {
          sky.nextShoot = now + 5000 + Math.random() * 9000;
          const a = (200 + Math.random() * 25) * Math.PI / 180;
          sky.shooters.push({ x: sky.w * (0.35 + Math.random() * 0.65), y: Math.random() * sky.h * 0.45, vx: Math.cos(a) * 900, vy: -Math.sin(a) * 900, life: 0, max: 0.75 + Math.random() * 0.4 });
        }
        sky.shooters = sky.shooters.filter((m) => (m.life += dt) < m.max);
        for (const m of sky.shooters) {
          const k = m.life / m.max, x = m.x + m.vx * m.life, y = m.y + m.vy * m.life;
          const g = c.createLinearGradient(x, y, x - m.vx * 0.12, y - m.vy * 0.12);
          g.addColorStop(0, `rgba(255,255,255,${0.9 * (1 - k)})`); g.addColorStop(1, 'rgba(255,255,255,0)');
          c.globalAlpha = 1; c.strokeStyle = g; c.lineWidth = 1.6; c.lineCap = 'round';
          c.beginPath(); c.moveTo(x, y); c.lineTo(x - m.vx * 0.12, y - m.vy * 0.12); c.stroke();
        }
      }
      c.globalAlpha = 1;
    }
    if (!still && mode !== 'off' && !document.hidden) sky.raf = requestAnimationFrame(draw);
    else sky.raf = 0;
  }
  function startSky() {
    if (!document.body) return;
    applyMedia();
    if (!sky.canvas) {
      sky.canvas = document.createElement('canvas');
      sky.canvas.id = 'skyCanvas';
      sky.canvas.setAttribute('aria-hidden', 'true');
      sky.canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:0';
      document.body.prepend(sky.canvas);
      sky.ctx = sky.canvas.getContext('2d');
      addEventListener('resize', resize);
      addEventListener('pointermove', (e) => { sky.mx = e.clientX / innerWidth - 0.5; sky.my = e.clientY / innerHeight - 0.5; }, { passive: true });
      document.addEventListener('visibilitychange', () => { if (!document.hidden && !sky.raf) sky.raf = requestAnimationFrame(draw); });
      resize();
    }
    cancelAnimationFrame(sky.raf);
    sky.last = 0;
    sky.raf = requestAnimationFrame(draw);
  }
  listeners.add(() => { if (sky.canvas) startSky(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startSky); else startSky();

  window.CTTheme = {
    THEMES, DEFAULTS, media: () => media.key,
    get prefs() { return prefs; },
    set: setPrefs,
    reset() { localStorage.removeItem(KEY); prefs = load(); apply(); },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    apply,
  };
  apply();
})();
