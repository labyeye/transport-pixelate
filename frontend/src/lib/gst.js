// GST state codes and the code lists of the e-way bill portal.
export const STATES = [
  [35, "Andaman and Nicobar"], [37, "Andhra Pradesh"], [12, "Arunachal Pradesh"], [18, "Assam"], [10, "Bihar"],
  [4, "Chandigarh"], [22, "Chhattisgarh"], [26, "Dadra & Nagar Haveli and Daman & Diu"], [7, "Delhi"], [30, "Goa"],
  [24, "Gujarat"], [6, "Haryana"], [2, "Himachal Pradesh"], [1, "Jammu and Kashmir"], [20, "Jharkhand"],
  [29, "Karnataka"], [32, "Kerala"], [38, "Ladakh"], [31, "Lakshadweep"], [23, "Madhya Pradesh"], [27, "Maharashtra"],
  [14, "Manipur"], [17, "Meghalaya"], [15, "Mizoram"], [13, "Nagaland"], [21, "Odisha"], [34, "Puducherry"],
  [3, "Punjab"], [8, "Rajasthan"], [11, "Sikkim"], [33, "Tamil Nadu"], [36, "Telangana"], [16, "Tripura"],
  [9, "Uttar Pradesh"], [5, "Uttarakhand"], [19, "West Bengal"], [97, "Other Territory"], [99, "Other Countries"],
];
export const stateName = (c) => STATES.find(([k]) => k === c)?.[1] ?? "";
export const DOC_TYPES = [["INV", "Tax invoice"], ["BIL", "Bill of supply"], ["CHL", "Delivery challan"], ["BOE", "Bill of entry"], ["OTH", "Other"]];
export const SUPPLY_TYPES = [
  [1, "Supply"], [2, "Import"], [3, "Export"], [4, "Job work"], [5, "For own use"], [6, "Job work returns"],
  [7, "Sales return"], [8, "Others"], [9, "SKD/CKD/Lots"], [10, "Line sales"], [11, "Recipient not known"], [12, "Exhibition or fairs"],
];
export const UNITS = [
  ["NOS", "Numbers"], ["KGS", "Kilograms"], ["MTS", "Metric ton"], ["QTL", "Quintal"], ["BAG", "Bags"], ["BOX", "Box"],
  ["CTN", "Cartons"], ["PCS", "Pieces"], ["PAC", "Packs"], ["LTR", "Litres"], ["KLR", "Kilolitre"], ["MTR", "Metres"],
  ["ROL", "Rolls"], ["DRM", "Drums"], ["BDL", "Bundles"], ["BAL", "Bale"], ["SQM", "Square metres"], ["SQF", "Square feet"],
  ["CBM", "Cubic metres"], ["SET", "Sets"], ["PRS", "Pairs"], ["DOZ", "Dozens"], ["CAN", "Cans"], ["BTL", "Bottles"], ["UNT", "Units"], ["OTH", "Others"],
];
export const PORTAL = "https://ewaybillgst.gov.in";
