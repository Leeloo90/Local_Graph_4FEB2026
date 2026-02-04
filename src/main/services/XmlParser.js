const fs = require('fs');
const path = require('path');
const { XMLParser } = require('fast-xml-parser');

/**
 * Professional XML Ingest Engine for Story Graph
 * Parses DaVinci Resolve FCP7 XML exports for Virtual Multicam system
 */
class XmlParser {
  constructor(db) {
    this.db = db;
    this.parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      textNodeName: '#text',
      parseAttributeValue: true,
      trimValues: true
    });
  }

  /**
   * Parse XML file and extract all relevant information
   * @param {string} xmlPath - Path to the XML file
   * @param {string} projectId - Current project ID
   * @returns {Promise<Object>} Parsed XML data with verification results
   */
  async parseXmlFile(xmlPath, projectId) {
    try {
      // Read XML file
      const xmlContent = fs.readFileSync(xmlPath, 'utf8');
      const result = this.parser.parse(xmlContent);

      if (!result.xmeml || !result.xmeml.sequence) {
        throw new Error('Invalid FCP7 XML structure');
      }

      const sequence = result.xmeml.sequence;

      // Extract basic info
      const multicamName = sequence.name || 'Imported Multicam';
      const timebase = parseInt(sequence.rate?.timebase) || 25;
      const startTimecode = parseInt(sequence.timecode?.frame) || 0;

      console.log(`Parsing XML: ${multicamName}, ${timebase} fps, start frame: ${startTimecode}`);

      // Extract all clips from video and audio tracks
      const clips = this.extractClips(sequence, timebase);

      console.log(`Extracted ${clips.length} clips from XML`);

      // Verify files exist in media library
      const verification = this.verifyFiles(clips, projectId);

      return {
        success: true,
        multicamName,
        timebase,
        startTimecode,
        clips,
        verification
      };
    } catch (error) {
      console.error('XML parsing error:', error);
      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Extract all clips from video and audio tracks
   * @param {Object} sequence - XML sequence object
   * @param {number} timebase - Framerate
   * @returns {Array} Array of clip objects
   */
  extractClips(sequence, timebase) {
    const clips = [];
    const fileRegistry = new Map(); // Track file definitions by ID

    // Process video tracks
    if (sequence.media?.video?.track) {
      let videoTracks = sequence.media.video.track;
      // Ensure array
      if (!Array.isArray(videoTracks)) {
        videoTracks = [videoTracks];
      }

      videoTracks.forEach((track, trackIndex) => {
        this.processTrack(track, trackIndex + 1, 'video', clips, fileRegistry, timebase);
      });
    }

    // Process audio tracks
    if (sequence.media?.audio?.track) {
      let audioTracks = sequence.media.audio.track;
      // Ensure array
      if (!Array.isArray(audioTracks)) {
        audioTracks = [audioTracks];
      }

      audioTracks.forEach((track, trackIndex) => {
        this.processTrack(track, trackIndex + 1, 'audio', clips, fileRegistry, timebase);
      });
    }

    return clips;
  }

  /**
   * Process a single track (video or audio)
   * @param {Object} track - Track object from XML
   * @param {number} trackIndex - Track number (1-indexed)
   * @param {string} trackType - 'video' or 'audio'
   * @param {Array} clips - Clips array to populate
   * @param {Map} fileRegistry - File definitions registry
   * @param {number} timebase - Framerate
   */
  processTrack(track, trackIndex, trackType, clips, fileRegistry, timebase) {
    if (!track.clipitem) return;

    let clipItems = track.clipitem;
    // Ensure array
    if (!Array.isArray(clipItems)) {
      clipItems = [clipItems];
    }

    clipItems.forEach(clipItem => {
      // Get file information
      let fileInfo = null;

      // If file is embedded, use it directly
      if (clipItem.file && clipItem.file.pathurl) {
        fileInfo = clipItem.file;
        const fileId = clipItem.file['@_id'];
        if (fileId) {
          fileRegistry.set(fileId, fileInfo);
        }
      }
      // If file is referenced by ID, look it up
      else if (clipItem.file && clipItem.file['@_id']) {
        fileInfo = fileRegistry.get(clipItem.file['@_id']);
      }

      if (!fileInfo || !fileInfo.pathurl) {
        console.warn(`No file path found for clip: ${clipItem.name}`);
        return;
      }

      // Decode URL-encoded path
      let filePath = fileInfo.pathurl;
      if (filePath.startsWith('file://')) {
        filePath = filePath.substring(7);
      }
      filePath = decodeURIComponent(filePath);

      // Extract clip data
      const clip = {
        name: clipItem.name,
        filePath: filePath,
        timelineStart: parseInt(clipItem.start) || 0,
        timelineEnd: parseInt(clipItem.end) || 0,
        sourceIn: parseInt(clipItem.in) || 0,
        sourceOut: parseInt(clipItem.out) || 0,
        trackType,
        trackIndex,
        duration: parseInt(clipItem.duration) || 0,
        enabled: clipItem.enabled === 'TRUE',
        clipId: clipItem['@_id'],
        fileId: clipItem.file?.['@_id'] || null
      };

      // Handle audio source track index (for mono files on multi-channel tracks)
      if (trackType === 'audio' && clipItem.sourcetrack) {
        clip.sourceTrackIndex = parseInt(clipItem.sourcetrack.trackindex) || 1;
      }

      // Get channel count from file info
      if (fileInfo.media?.audio?.channelcount) {
        clip.channelCount = parseInt(fileInfo.media.audio.channelcount);
      }

      clips.push(clip);
    });
  }

  /**
   * Verify that all files exist in the media library
   * @param {Array} clips - Array of clip objects
   * @param {string} projectId - Current project ID
   * @returns {Object} Verification results
   */
  verifyFiles(clips, projectId) {
    const uniquePaths = [...new Set(clips.map(c => c.filePath))];
    const foundFiles = [];
    const missingFiles = [];
    const fileMap = new Map(); // Map file paths to media_library IDs

    uniquePaths.forEach(filePath => {
      // Try to find file in media library by exact path match
      let file = this.db.prepare(`
        SELECT id, file_path, clean_name, media_type, audio_channels, fps, duration
        FROM media_library
        WHERE project_id = ? AND file_path = ?
      `).get(projectId, filePath);

      // If not found by exact path, try by filename match
      if (!file) {
        const fileName = path.basename(filePath);
        file = this.db.prepare(`
          SELECT id, file_path, clean_name, media_type, audio_channels, fps, duration
          FROM media_library
          WHERE project_id = ? AND file_name = ?
        `).get(projectId, fileName);
      }

      if (file) {
        foundFiles.push({
          path: filePath,
          id: file.id,
          name: file.clean_name,
          type: file.media_type,
          channels: file.audio_channels,
          fps: file.fps,
          duration: file.duration
        });
        fileMap.set(filePath, file.id);
      } else {
        missingFiles.push({
          path: filePath,
          name: path.basename(filePath)
        });
      }
    });

    return {
      foundFiles,
      missingFiles,
      fileMap,
      allFilesFound: missingFiles.length === 0,
      foundCount: foundFiles.length,
      missingCount: missingFiles.length,
      totalCount: uniquePaths.length
    };
  }

  /**
   * Apply mono-to-stereo mirroring logic
   * For mono files placed on stereo tracks, create duplicate links for both channels
   * @param {Array} clips - Array of clip objects
   * @param {Map} fileMap - Map of file paths to media library IDs
   * @returns {Array} Processed clips with mirrored mono tracks
   */
  applyMonoMirror(clips, fileMap) {
    const processedClips = [];

    clips.forEach(clip => {
      const mediaId = fileMap.get(clip.filePath);
      if (!mediaId) return;

      // Get file info from database
      const fileInfo = this.db.prepare(`
        SELECT audio_channels FROM media_library WHERE id = ?
      `).get(mediaId);

      // If audio clip is mono (1 channel) but track suggests stereo usage
      if (clip.trackType === 'audio' && fileInfo?.audio_channels === 1) {
        // Mirror to both left and right channels
        processedClips.push({
          ...clip,
          channelMapping: 'L' // Left channel
        });
        processedClips.push({
          ...clip,
          channelMapping: 'R' // Right channel
        });
      } else {
        processedClips.push(clip);
      }
    });

    return processedClips;
  }
}

module.exports = XmlParser;
