import { describe, expect, it } from 'vitest'
import { normalizeDistances, requestedRotation } from './distance.ts'

describe('口语长度', () => {
  it.each([
    ['茶几往左挪半米', '茶几往左挪50cm'],
    ['一米半', '150cm'],
    ['一米二', '120cm'],
    ['一米二十', '120cm'],
    ['1米05', '105cm'],
    ['一米二厘米', '102cm'],
    ['1米20厘米', '120cm'],
    ['两米二十公分', '220cm'],
    ['往左移 一点五 米', '往左移 150cm'],
    ['十二点五厘米', '12.5cm'],
    ['二十公分', '20cm'],
    ['向右挪 一百零五 厘米', '向右挪 105cm'],
    ['一百二公分', '120cm'],
    ['一米二五', '125cm'],
    ['１．２米', '120cm'],
    ['-1.2m', '-120cm'],
    ['0.29 M', '29cm'],
    ['+15 CM', '+15cm'],
    ['1m 4cm', '104cm'],
    ['1m20cm', '120cm'],
    ['left half a metre', 'left 50cm'],
    ['left twenty-five centimeters', 'left 25cm'],
    ['right two meters', 'right 200cm'],
    ['forward 12.5 centimeters', 'forward 12.5cm'],
    ['把书房2的米家台灯往右一米，再往下挪十厘米', '把书房2的米家台灯往右100cm，再往下挪10cm'],
  ])('仅替换测量短语 %s', (text, expected) => {
    expect(normalizeDistances(text)).toBe(expected)
    expect(normalizeDistances(expected)).toBe(expected)
  })
  it.each([
    '米家台灯',
    '书房2米家智能台灯',
    '稍微往左挪一点',
    '主卧12平米',
    '书房 10m²',
    '书房 10m2',
    '2min',
    '10mm',
    '茶几向右挪50',
    '左移一点点',
    '再往右一小步',
    '二十三十米',
    '往右挪一两米',
    '向前挪三四米',
    '三分之二米',
  ])('不凭空添加距离 %s', (text) => expect(normalizeDistances(text)).toBe(text))
})

describe('旋转角度', () => {
  it.each([
    ['旋转180度', 180, 0],
    ['旋转到180度', 180, 180],
    ['那把书房床转到零度吧', 270, 0],
    ['逆时针90°', 30, 300],
    ['顺时针再转九十度', 355, 85],
    ['转半圈', 270, 90],
    ['旋转四分之一圈', 90, 180],
    ['左转四分之三圈', 10, 100],
    ['旋转三分之二圈', 0, 240],
    ['旋转一百八度', 90, 270],
    ['把它向左转四十五度', 30, 345],
    ['旋转负九十度', 25, 295],
    ['把朝向设为一百八十度', 90, 180],
    ['转 １２．５ 度', 355, 7.5],
    ['Rotate it clockwise by 90 degrees', 355, 85],
    ['turn it counter-clockwise by 45°', 0, 315],
    ['rotate to 270 degrees', 70, 270],
    ['rotate it 90 degrees to the left', 120, 30],
    ['turn it ninety degrees counterclockwise', 30, 300],
    ['turn it a quarter turn', 310, 40],
    ['rotate by one hundred and eighty degrees', 30, 210],
    ['turn it half a turn', 70, 250],
  ] as const)('%s', (text, current, expected) => {
    expect(requestedRotation(text, current)).toBe(expected)
  })
  it.each([
    '把空调温度调到23度',
    '转一下',
    '90度',
    '旋转到',
    '旋转180度吗',
    '别旋转180度',
    '先别把书房床旋转180度',
    '不旋转九十度',
    '不需要转180度',
    '往左转90度还是180度',
    '转90或180度',
    '旋转零分之一圈',
    '旋转一两圈',
    '转个四五十度',
    '往左转九十度还是右转九十度',
    '转四十五到九十度',
    'rotate 40 to 90 degrees',
    'rotate 45-90 degrees',
    'rotate about 90 degrees',
    'rotate 45 or 90 degrees',
    '把它旋转90度，再转90度',
    '逆时针还是顺时针转180度',
    '旋转90度左右',
    '要是旋转180度会怎样',
    'how do I rotate by 90 degrees?',
    'do not rotate 180 degrees',
    'set temperature to 24 degrees',
    '旋转空调的温度调到24度',
    'turn on the light at 30 degrees',
  ])('不推断未授权的旋转 %s', (text) => expect(requestedRotation(text, 30)).toBeUndefined())

  it('当前朝向损坏时不代入未知值', () => {
    expect(requestedRotation('旋转90度', NaN)).toBeUndefined()
  })
})
