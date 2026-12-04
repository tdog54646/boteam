const mascots = ['A1', 'B1', 'E1', 'F1', 'G1', 'H1']

export function botMascot(id = '') {
  const seed = Array.from(id).reduce((sum, c) => (sum * 31 + c.codePointAt(0)) >>> 0, 0)
  return mascots[seed % mascots.length]
}

export const allMascots = ['A1','B1','D1','E1','F1','G1','H1','H2','I1','J1','K2','L2','M1','N1','O1','P3','Q1','R3','S2','T1']
export const selectableMascots = allMascots.filter(id => id !== 'S2')
export const botAvatarBytes = 2 * 1024 * 1024
export const avatarOf = bot => bot?.avatar || 'mascot:' + botMascot(bot?.id)

export const mascotColors = ['#b3dbf4','#ffffff','#c9b8e8','#f4c4cf','#f8cfa8','#f6e3a1','#c5dfb5','#b5e3d8','#8fa3b8','#3a3f4b','#1f2126']
export const mascotOutfits = ['tie','detective','hard-hat','reviewer','night-shift','artist','scientist','party','security']

export function mascotLook(color, outfit) {
  if (color != null && (typeof color !== 'string' || !/^#[a-f0-9]{6}$/.test(color))) throw new Error('头像背景颜色无效。')
  if (outfit != null && (typeof outfit !== 'string' || !/^[a-z0-9-]{1,40}$/.test(outfit))) throw new Error('头像装扮无效。')
  return {...(color && {color}),...(outfit && {outfit})}
}

export function darkMascotTile(color) {
  const channels = [1,3,5].map(i => {
    const n = parseInt(color.slice(i,i+2),16)/255
    return n<=0.04045 ? n/12.92 : ((n+0.055)/1.055)**2.4
  })
  return channels[0]*0.2126 + channels[1]*0.7152 + channels[2]*0.0722 < 0.18
}
